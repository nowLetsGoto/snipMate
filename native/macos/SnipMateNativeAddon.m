#import <Foundation/Foundation.h>
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ImageIO/ImageIO.h>
#include <node_api.h>
#include <stdlib.h>
#include <string.h>

static napi_value undefinedValue(napi_env env) {
  napi_value value;
  napi_get_undefined(env, &value);
  return value;
}

static napi_value numberValue(napi_env env, double number) {
  napi_value value;
  napi_create_double(env, number, &value);
  return value;
}

static napi_value stringValue(napi_env env, NSString *string) {
  napi_value value;
  napi_create_string_utf8(env, (string ?: @"").UTF8String, NAPI_AUTO_LENGTH, &value);
  return value;
}

static void setProperty(napi_env env, napi_value object, const char *name, napi_value value) {
  napi_set_named_property(env, object, name, value);
}

static napi_value pngBufferFromImage(napi_env env, CGImageRef image) {
  if (image == NULL) {
    napi_throw_error(env, NULL, "CoreGraphics capture failed");
    return undefinedValue(env);
  }

  NSMutableData *data = [NSMutableData data];
  CGImageDestinationRef destination = CGImageDestinationCreateWithData(
      (__bridge CFMutableDataRef)data, CFSTR("public.png"), 1, NULL);
  if (destination == NULL) {
    CGImageRelease(image);
    napi_throw_error(env, NULL, "CGImageDestinationCreateWithData failed");
    return undefinedValue(env);
  }

  CGImageDestinationAddImage(destination, image, NULL);
  bool ok = CGImageDestinationFinalize(destination);
  CFRelease(destination);
  CGImageRelease(image);
  if (!ok) {
    napi_throw_error(env, NULL, "PNG encoding failed");
    return undefinedValue(env);
  }

  napi_value buffer;
  napi_create_buffer_copy(env, data.length, data.bytes, NULL, &buffer);
  return buffer;
}

static napi_value listWindows(napi_env env, napi_callback_info info) {
  (void)info;
  CGWindowListOption options =
      kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements;
  CFArrayRef raw = CGWindowListCopyWindowInfo(options, kCGNullWindowID);
  if (raw == NULL) {
    napi_throw_error(env, NULL, "CGWindowListCopyWindowInfo failed");
    return undefinedValue(env);
  }

  NSArray *windows = CFBridgingRelease(raw);
  napi_value result;
  napi_create_array(env, &result);
  uint32_t outputIndex = 0;

  for (NSDictionary *window in windows) {
    NSNumber *layer = window[(id)kCGWindowLayer];
    NSNumber *alpha = window[(id)kCGWindowAlpha];
    if (layer.integerValue != 0 || alpha.doubleValue <= 0) continue;

    NSDictionary *bounds = window[(id)kCGWindowBounds];
    CGRect rect = CGRectZero;
    if (bounds == nil ||
        !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bounds, &rect) ||
        rect.size.width <= 0 || rect.size.height <= 0) {
      continue;
    }

    napi_value item;
    napi_create_object(env, &item);
    setProperty(env, item, "app", stringValue(env, window[(id)kCGWindowOwnerName]));
    setProperty(env, item, "x", numberValue(env, rect.origin.x));
    setProperty(env, item, "y", numberValue(env, rect.origin.y));
    setProperty(env, item, "w", numberValue(env, rect.size.width));
    setProperty(env, item, "h", numberValue(env, rect.size.height));
    napi_set_element(env, result, outputIndex++, item);
  }
  return result;
}

static CGImageRef createDisplayImage(uint32_t displayId) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  CGImageRef image = CGDisplayCreateImage((CGDirectDisplayID)displayId);
#pragma clang diagnostic pop
  return image;
}

static napi_value captureDisplay(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc != 1) {
    napi_throw_type_error(env, NULL, "captureDisplay requires a display id");
    return undefinedValue(env);
  }

  uint32_t displayId = 0;
  if (napi_get_value_uint32(env, argv[0], &displayId) != napi_ok || displayId == 0) {
    napi_throw_type_error(env, NULL, "invalid display id");
    return undefinedValue(env);
  }

  CGImageRef image = createDisplayImage(displayId);
  if (image == NULL) {
    napi_throw_error(env, NULL, "CGDisplayCreateImage failed");
    return undefinedValue(env);
  }

  return pngBufferFromImage(env, image);
}

static bool windowIdFromHandle(
    napi_env env,
    napi_value handle,
    CGWindowID *windowId,
    const char **error) {
  bool isBuffer = false;
  napi_is_buffer(env, handle, &isBuffer);
  void *bytes = NULL;
  size_t byteLength = 0;
  if (!isBuffer || napi_get_buffer_info(env, handle, &bytes, &byteLength) != napi_ok ||
      byteLength < sizeof(void *)) {
    *error = "invalid native window handle";
    return false;
  }

  void *nativePointer = NULL;
  memcpy(&nativePointer, bytes, sizeof(void *));
  if (nativePointer == NULL) {
    *error = "empty native window handle";
    return false;
  }

  id nativeObject = (__bridge id)nativePointer;
  NSWindow *window = nil;
  if ([nativeObject isKindOfClass:[NSWindow class]]) {
    window = (NSWindow *)nativeObject;
  } else if ([nativeObject isKindOfClass:[NSView class]]) {
    window = [(NSView *)nativeObject window];
  }
  if (window == nil || window.windowNumber <= 0) {
    *error = "unable to resolve CGWindowID from native window handle";
    return false;
  }
  *windowId = (CGWindowID)window.windowNumber;
  return true;
}

static CGImageRef createDisplayImageBelowWindow(uint32_t displayId, CGWindowID windowId) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  CGImageRef image = CGWindowListCreateImage(
      CGDisplayBounds((CGDirectDisplayID)displayId),
      kCGWindowListOptionOnScreenBelowWindow,
      windowId,
      kCGWindowImageDefault);
#pragma clang diagnostic pop
  return image;
}

/*
 * Electron 在 macOS 上把 BrowserWindow.getNativeWindowHandle() 暴露为 NSView*。
 * 通过该 view 所在的 NSWindow.windowNumber 获得 CGWindowID，再以
 * kCGWindowListOptionOnScreenBelowWindow 采集其下方的完整显示器。
 *
 * 这样滚动截图不用在每帧前 setOpacity(0) 隐藏整张 capture 窗，选区边框和
 * 右侧预览可以持续可见，同时不会被写入拼接源图。
 */
static napi_value captureDisplayBelowWindow(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc != 2) {
    napi_throw_type_error(env, NULL, "captureDisplayBelowWindow requires a display id and native window handle");
    return undefinedValue(env);
  }

  uint32_t displayId = 0;
  if (napi_get_value_uint32(env, argv[0], &displayId) != napi_ok || displayId == 0) {
    napi_throw_type_error(env, NULL, "invalid display id");
    return undefinedValue(env);
  }

  CGWindowID windowId = kCGNullWindowID;
  const char *handleError = NULL;
  if (!windowIdFromHandle(env, argv[1], &windowId, &handleError)) {
    napi_throw_type_error(env, NULL, handleError);
    return undefinedValue(env);
  }

  CGImageRef image = createDisplayImageBelowWindow(displayId, windowId);
  if (image == NULL) {
    napi_throw_error(env, NULL, "CGWindowListCreateImage failed");
    return undefinedValue(env);
  }
  return pngBufferFromImage(env, image);
}

typedef struct {
  napi_async_work work;
  napi_deferred deferred;
  uint32_t displayId;
  CGWindowID windowId;
  bool belowWindow;
  void *pngBytes;
  size_t pngLength;
  const char *error;
} CaptureWork;

static void executeCapture(napi_env env, void *data) {
  (void)env;
  CaptureWork *job = data;
  @autoreleasepool {
    CGImageRef image = job->belowWindow
        ? createDisplayImageBelowWindow(job->displayId, job->windowId)
        : createDisplayImage(job->displayId);
    if (image == NULL) {
      job->error = "CGWindowListCreateImage failed";
      return;
    }

    NSMutableData *png = [NSMutableData data];
    CGImageDestinationRef destination = CGImageDestinationCreateWithData(
        (__bridge CFMutableDataRef)png, CFSTR("public.png"), 1, NULL);
    if (destination == NULL) {
      CGImageRelease(image);
      job->error = "CGImageDestinationCreateWithData failed";
      return;
    }
    CGImageDestinationAddImage(destination, image, NULL);
    bool ok = CGImageDestinationFinalize(destination);
    CFRelease(destination);
    CGImageRelease(image);
    if (!ok) {
      job->error = "PNG encoding failed";
      return;
    }

    job->pngLength = png.length;
    job->pngBytes = malloc(job->pngLength);
    if (job->pngBytes == NULL) {
      job->error = "unable to allocate PNG buffer";
      return;
    }
    memcpy(job->pngBytes, png.bytes, job->pngLength);
  }
}

static void cleanupCaptureWork(napi_env env, CaptureWork *job) {
  free(job->pngBytes);
  if (env != NULL && job->work != NULL) {
    (void)napi_delete_async_work(env, job->work);
  }
  free(job);
}

static void rejectCaptureWork(napi_env env, CaptureWork *job, const char *text) {
  napi_value message;
  napi_value error;
  if (napi_create_string_utf8(env, text, NAPI_AUTO_LENGTH, &message) != napi_ok) return;
  if (napi_create_error(env, NULL, message, &error) != napi_ok) return;
  (void)napi_reject_deferred(env, job->deferred, error);
}

static void completeCapture(napi_env env, napi_status status, void *data) {
  CaptureWork *job = data;
  // 环境清理或显式取消时不再创建任何 JS 值；此时只释放 native 资源。
  if (env == NULL || status == napi_cancelled) {
    cleanupCaptureWork(env, job);
    return;
  }
  if (status != napi_ok || job->error != NULL) {
    rejectCaptureWork(
        env,
        job,
        job->error != NULL ? job->error : "asynchronous capture failed");
  } else {
    napi_value buffer;
    // Electron 的 N-API 环境可能在退出阶段拒绝 external Buffer；始终创建
    // 由 Node 管理生命周期的副本，避免 native malloc 与 V8 finalizer 交叉。
    napi_status copyStatus = napi_create_buffer_copy(
        env, job->pngLength, job->pngBytes, NULL, &buffer);
    if (copyStatus == napi_ok) {
      (void)napi_resolve_deferred(env, job->deferred, buffer);
    } else {
      rejectCaptureWork(env, job, "unable to create PNG buffer");
    }
  }
  cleanupCaptureWork(env, job);
}

static napi_value queueCapture(
    napi_env env,
    uint32_t displayId,
    CGWindowID windowId,
    bool belowWindow,
    const char *resourceNameText) {
  CaptureWork *job = calloc(1, sizeof(CaptureWork));
  if (job == NULL) {
    napi_throw_error(env, NULL, "unable to allocate capture work");
    return undefinedValue(env);
  }
  job->displayId = displayId;
  job->windowId = windowId;
  job->belowWindow = belowWindow;

  napi_value promise;
  napi_value resourceName;
  if (napi_create_string_utf8(
          env, resourceNameText, NAPI_AUTO_LENGTH, &resourceName) != napi_ok ||
      napi_create_promise(env, &job->deferred, &promise) != napi_ok) {
    free(job);
    napi_throw_error(env, NULL, "unable to initialize capture promise");
    return undefinedValue(env);
  }
  napi_status status = napi_create_async_work(
      env,
      NULL,
      resourceName,
      executeCapture,
      completeCapture,
      job,
      &job->work);
  if (status != napi_ok) {
    free(job);
    napi_throw_error(env, NULL, "unable to create capture work");
    return undefinedValue(env);
  }
  if (napi_queue_async_work(env, job->work) != napi_ok) {
    napi_delete_async_work(env, job->work);
    free(job);
    napi_throw_error(env, NULL, "unable to queue capture work");
    return undefinedValue(env);
  }
  return promise;
}

static napi_value captureDisplayAsync(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc != 1) {
    napi_throw_type_error(env, NULL, "captureDisplayAsync requires a display id");
    return undefinedValue(env);
  }

  uint32_t displayId = 0;
  if (napi_get_value_uint32(env, argv[0], &displayId) != napi_ok || displayId == 0) {
    napi_throw_type_error(env, NULL, "invalid display id");
    return undefinedValue(env);
  }
  return queueCapture(
      env, displayId, kCGNullWindowID, false, "SnipMateCaptureDisplay");
}

static napi_value captureDisplayBelowWindowAsync(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc != 2) {
    napi_throw_type_error(env, NULL, "captureDisplayBelowWindowAsync requires a display id and native window handle");
    return undefinedValue(env);
  }

  uint32_t displayId = 0;
  if (napi_get_value_uint32(env, argv[0], &displayId) != napi_ok || displayId == 0) {
    napi_throw_type_error(env, NULL, "invalid display id");
    return undefinedValue(env);
  }

  CGWindowID windowId = kCGNullWindowID;
  const char *handleError = NULL;
  if (!windowIdFromHandle(env, argv[1], &windowId, &handleError)) {
    napi_throw_type_error(env, NULL, handleError);
    return undefinedValue(env);
  }
  return queueCapture(
      env, displayId, windowId, true, "SnipMateCaptureBelowWindow");
}

static napi_value init(napi_env env, napi_value exports) {
  napi_property_descriptor properties[] = {
    { "listWindows", NULL, listWindows, NULL, NULL, NULL, napi_default, NULL },
    { "captureDisplay", NULL, captureDisplay, NULL, NULL, NULL, napi_default, NULL },
    { "captureDisplayAsync", NULL, captureDisplayAsync, NULL, NULL, NULL, napi_default, NULL },
    { "captureDisplayBelowWindow", NULL, captureDisplayBelowWindow, NULL, NULL, NULL, napi_default, NULL },
    { "captureDisplayBelowWindowAsync", NULL, captureDisplayBelowWindowAsync, NULL, NULL, NULL, napi_default, NULL }
  };
  napi_define_properties(env, exports, 5, properties);
  return exports;
}

NAPI_MODULE(snipmate_native, init)
