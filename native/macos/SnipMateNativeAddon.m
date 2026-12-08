#import <Foundation/Foundation.h>
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ApplicationServices/ApplicationServices.h>
#import <ImageIO/ImageIO.h>
#import <Vision/Vision.h>
#include <node_api.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include <stdatomic.h>
#include <unistd.h>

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

static NSString *recognitionLanguageFromCString(const char *language) {
  if (language == NULL || strcmp(language, "auto") == 0) {
    return nil;
  }
  if (strcmp(language, "zh-Hans") == 0) {
    return @"zh-Hans";
  }
  if (strcmp(language, "en-US") == 0) {
    return @"en-US";
  }
  return nil;
}

typedef struct {
  napi_async_work work;
  napi_deferred deferred;
  void *imageBytes;
  size_t imageLength;
  char *language;
  char *text;
  const char *error;
  bool errorOwned;
} TextRecognitionWork;

static void executeTextRecognition(napi_env env, void *data) {
  (void)env;
  TextRecognitionWork *job = data;
  @autoreleasepool {
    NSData *imageData = [NSData dataWithBytes:job->imageBytes length:job->imageLength];
    CGImageSourceRef source = CGImageSourceCreateWithData((__bridge CFDataRef)imageData, NULL);
    if (source == NULL) {
      job->error = "Vision OCR 无法读取图片";
      return;
    }

    CGImageRef image = CGImageSourceCreateImageAtIndex(source, 0, NULL);
    CFRelease(source);
    if (image == NULL) {
      job->error = "Vision OCR 无法解码图片";
      return;
    }

    VNRecognizeTextRequest *request = [[VNRecognizeTextRequest alloc] init];
    request.recognitionLevel = VNRequestTextRecognitionLevelAccurate;
    request.usesLanguageCorrection = YES;
    NSString *language = recognitionLanguageFromCString(job->language);
    request.recognitionLanguages = language != nil
        ? @[language]
        : @[@"zh-Hans", @"en-US"];

    VNImageRequestHandler *handler = [[VNImageRequestHandler alloc]
        initWithCGImage:image options:@{}];
    NSError *requestError = nil;
    [handler performRequests:@[request] error:&requestError];
    CGImageRelease(image);
    if (requestError != nil) {
      const char *message = requestError.localizedDescription.UTF8String;
      job->error = strdup(message != NULL ? message : "Vision OCR 请求失败");
      job->errorOwned = true;
      return;
    }

    NSArray<VNRecognizedTextObservation *> *observations = request.results;
    observations = [observations sortedArrayUsingComparator:
        ^NSComparisonResult(VNRecognizedTextObservation *left,
                            VNRecognizedTextObservation *right) {
      CGFloat leftTop = CGRectGetMaxY(left.boundingBox);
      CGFloat rightTop = CGRectGetMaxY(right.boundingBox);
      if (fabs(leftTop - rightTop) > 0.02) {
        return leftTop > rightTop ? NSOrderedAscending : NSOrderedDescending;
      }
      CGFloat leftX = CGRectGetMinX(left.boundingBox);
      CGFloat rightX = CGRectGetMinX(right.boundingBox);
      if (fabs(leftX - rightX) < 0.002) return NSOrderedSame;
      return leftX < rightX ? NSOrderedAscending : NSOrderedDescending;
    }];

    NSMutableString *recognized = [NSMutableString string];
    for (VNRecognizedTextObservation *observation in observations) {
      VNRecognizedText *candidate = [[observation topCandidates:1] firstObject];
      NSString *text = candidate.string;
      if (text.length == 0) continue;
      if (recognized.length > 0) [recognized appendString:@"\n"];
      [recognized appendString:text];
    }
    job->text = strdup(recognized.UTF8String ?: "");
  }
}

static void cleanupTextRecognitionWork(napi_env env, TextRecognitionWork *job) {
  free(job->imageBytes);
  free(job->language);
  free(job->text);
  if (job->errorOwned) {
    free((void *)job->error);
  }
  if (env != NULL && job->work != NULL) {
    (void)napi_delete_async_work(env, job->work);
  }
  free(job);
}

static void rejectTextRecognitionWork(napi_env env, TextRecognitionWork *job, const char *text) {
  napi_value message;
  napi_value error;
  if (napi_create_string_utf8(env, text ?: "Vision OCR 失败", NAPI_AUTO_LENGTH, &message) != napi_ok) return;
  if (napi_create_error(env, NULL, message, &error) != napi_ok) return;
  (void)napi_reject_deferred(env, job->deferred, error);
}

static void completeTextRecognition(napi_env env, napi_status status, void *data) {
  TextRecognitionWork *job = data;
  if (env == NULL || status == napi_cancelled) {
    cleanupTextRecognitionWork(env, job);
    return;
  }
  if (status != napi_ok || job->error != NULL) {
    rejectTextRecognitionWork(
        env, job, job->error != NULL ? job->error : "Vision OCR 异步任务失败");
  } else {
    napi_value result;
    if (napi_create_string_utf8(env, job->text ?: "", NAPI_AUTO_LENGTH, &result) == napi_ok) {
      (void)napi_resolve_deferred(env, job->deferred, result);
    } else {
      rejectTextRecognitionWork(env, job, "Vision OCR 结果编码失败");
    }
  }
  cleanupTextRecognitionWork(env, job);
}

static napi_value recognizeTextAsync(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc != 2) {
    napi_throw_type_error(env, NULL, "recognizeTextAsync requires an image buffer and language");
    return undefinedValue(env);
  }

  bool isBuffer = false;
  void *imageBytes = NULL;
  size_t imageLength = 0;
  if (napi_is_buffer(env, argv[0], &isBuffer) != napi_ok || !isBuffer ||
      napi_get_buffer_info(env, argv[0], &imageBytes, &imageLength) != napi_ok ||
      imageBytes == NULL || imageLength == 0) {
    napi_throw_type_error(env, NULL, "invalid OCR image buffer");
    return undefinedValue(env);
  }

  size_t languageLength = 0;
  if (napi_get_value_string_utf8(env, argv[1], NULL, 0, &languageLength) != napi_ok) {
    napi_throw_type_error(env, NULL, "invalid OCR language");
    return undefinedValue(env);
  }

  TextRecognitionWork *job = calloc(1, sizeof(TextRecognitionWork));
  if (job == NULL) {
    napi_throw_error(env, NULL, "unable to allocate Vision OCR work");
    return undefinedValue(env);
  }
  job->imageBytes = malloc(imageLength);
  job->language = malloc(languageLength + 1);
  if (job->imageBytes == NULL || job->language == NULL) {
    free(job->imageBytes);
    free(job->language);
    free(job);
    napi_throw_error(env, NULL, "unable to allocate Vision OCR input");
    return undefinedValue(env);
  }
  memcpy(job->imageBytes, imageBytes, imageLength);
  job->imageLength = imageLength;
  (void)napi_get_value_string_utf8(env, argv[1], job->language, languageLength + 1, &languageLength);

  napi_value promise;
  napi_value resourceName;
  if (napi_create_string_utf8(env, "SnipMateVisionOCR", NAPI_AUTO_LENGTH, &resourceName) != napi_ok ||
      napi_create_promise(env, &job->deferred, &promise) != napi_ok) {
    free(job->imageBytes);
    free(job->language);
    free(job);
    napi_throw_error(env, NULL, "unable to initialize Vision OCR promise");
    return undefinedValue(env);
  }

  napi_status status = napi_create_async_work(
      env, NULL, resourceName, executeTextRecognition, completeTextRecognition, job, &job->work);
  if (status != napi_ok || napi_queue_async_work(env, job->work) != napi_ok) {
    if (job->work != NULL) (void)napi_delete_async_work(env, job->work);
    free(job->imageBytes);
    free(job->language);
    free(job);
    napi_throw_error(env, NULL, "unable to queue Vision OCR work");
    return undefinedValue(env);
  }
  return promise;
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
    setProperty(env, item, "pid", numberValue(env, [window[(id)kCGWindowOwnerPID] doubleValue]));
    setProperty(env, item, "windowId", numberValue(env, [window[(id)kCGWindowNumber] doubleValue]));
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

static CGImageRef createRegionImageBelowWindow(CGRect rect, CGWindowID windowId) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  CGImageRef image = CGWindowListCreateImage(
      rect, kCGWindowListOptionOnScreenBelowWindow, windowId, kCGWindowImageDefault);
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
  bool region;
  CGRect regionRect;
  void *pngBytes;
  size_t pngLength;
  const char *error;
} CaptureWork;

static void executeCapture(napi_env env, void *data) {
  (void)env;
  CaptureWork *job = data;
  @autoreleasepool {
    CGImageRef image = job->region
        ? createRegionImageBelowWindow(job->regionRect, job->windowId)
        : job->belowWindow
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
    const CGRect *regionRect,
    const char *resourceNameText) {
  CaptureWork *job = calloc(1, sizeof(CaptureWork));
  if (job == NULL) {
    napi_throw_error(env, NULL, "unable to allocate capture work");
    return undefinedValue(env);
  }
  job->displayId = displayId;
  job->windowId = windowId;
  job->belowWindow = belowWindow;
  if (regionRect != NULL) {
    job->region = true;
    job->regionRect = *regionRect;
  }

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
      env, displayId, kCGNullWindowID, false, NULL, "SnipMateCaptureDisplay");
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
      env, displayId, windowId, true, NULL, "SnipMateCaptureBelowWindow");
}

/*
 * 坐标为全局显示器逻辑坐标（DIP）。只对选区调用 CGWindowListCreateImage，
 * 避免对完整显示器编码 PNG；尺寸是否与物理像素一致由主进程在返回后校验。
 */
static napi_value captureRegionBelowWindowAsync(napi_env env, napi_callback_info info) {
  size_t argc = 6;
  napi_value argv[6];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  uint32_t displayId = 0;
  if (argc != 6 ||
      napi_get_value_uint32(env, argv[0], &displayId) != napi_ok || displayId == 0) {
    napi_throw_type_error(env, NULL, "captureRegionBelowWindowAsync requires display id, window handle and DIP rect");
    return undefinedValue(env);
  }

  CGWindowID windowId = kCGNullWindowID;
  const char *handleError = NULL;
  if (!windowIdFromHandle(env, argv[1], &windowId, &handleError)) {
    napi_throw_type_error(env, NULL, handleError);
    return undefinedValue(env);
  }

  double x, y, width, height;
  if (napi_get_value_double(env, argv[2], &x) != napi_ok ||
      napi_get_value_double(env, argv[3], &y) != napi_ok ||
      napi_get_value_double(env, argv[4], &width) != napi_ok ||
      napi_get_value_double(env, argv[5], &height) != napi_ok ||
      !isfinite(x) || !isfinite(y) || !isfinite(width) || !isfinite(height) ||
      width <= 0 || height <= 0) {
    napi_throw_type_error(env, NULL, "invalid capture region");
    return undefinedValue(env);
  }

  CGRect bounds = CGDisplayBounds((CGDirectDisplayID)displayId);
  if (CGRectIsEmpty(bounds) ||
      x < CGRectGetMinX(bounds) - 1e-6 || y < CGRectGetMinY(bounds) - 1e-6 ||
      x + width > CGRectGetMaxX(bounds) + 1e-6 ||
      y + height > CGRectGetMaxY(bounds) + 1e-6) {
    napi_throw_range_error(env, NULL, "capture region outside display bounds");
    return undefinedValue(env);
  }

  CGRect rect = CGRectMake(x, y, width, height);
  return queueCapture(env, displayId, windowId, true, &rect, "SnipMateCaptureRegionBelowWindow");
}

/*
 * 只读全局滚轮监听：记录方向与序号，供渲染层把真实向上/向下滚动传给拼接器。
 * 监听不拦截、不修改事件；被系统超时禁用时自动恢复。
 */
static CFMachPortRef scrollEventTap = NULL;
static CFRunLoopSourceRef scrollEventSource = NULL;
static atomic_int lastScrollDirection = 0;
static atomic_ullong scrollSequence = 0;

static CGEventRef scrollTapCallback(
    CGEventTapProxy proxy, CGEventType type, CGEventRef event, void *userInfo) {
  (void)proxy;
  (void)userInfo;
  if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
    if (scrollEventTap != NULL) CGEventTapEnable(scrollEventTap, true);
    return event;
  }
  if (type == kCGEventScrollWheel) {
    int64_t delta = CGEventGetIntegerValueField(event, kCGScrollWheelEventDeltaAxis1);
    if (delta == 0) {
      const double precise = CGEventGetDoubleValueField(event, kCGScrollWheelEventFixedPtDeltaAxis1);
      if (precise > 0) delta = 1;
      else if (precise < 0) delta = -1;
    }
    if (delta != 0) {
      // Quartz 约定：delta > 0 为向上（内容下移），delta < 0 为向下（内容上移）。
      atomic_store(&lastScrollDirection, delta > 0 ? -1 : 1);
      atomic_fetch_add(&scrollSequence, 1);
    }
  }
  return event;
}

static napi_value startScrollMonitor(napi_env env, napi_callback_info info) {
  (void)info;
  if (scrollEventTap != NULL) {
    napi_value yes;
    napi_get_boolean(env, true, &yes);
    return yes;
  }
  if (!AXIsProcessTrusted()) {
    napi_value no;
    napi_get_boolean(env, false, &no);
    return no;
  }

  scrollEventTap = CGEventTapCreate(
      kCGSessionEventTap,
      kCGHeadInsertEventTap,
      kCGEventTapOptionListenOnly,
      CGEventMaskBit(kCGEventScrollWheel),
      scrollTapCallback,
      NULL);
  if (scrollEventTap == NULL) {
    napi_value no;
    napi_get_boolean(env, false, &no);
    return no;
  }
  scrollEventSource = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, scrollEventTap, 0);
  if (scrollEventSource == NULL) {
    CFRelease(scrollEventTap);
    scrollEventTap = NULL;
    napi_value no;
    napi_get_boolean(env, false, &no);
    return no;
  }
  CFRunLoopAddSource(CFRunLoopGetCurrent(), scrollEventSource, kCFRunLoopCommonModes);
  CGEventTapEnable(scrollEventTap, true);
  atomic_store(&lastScrollDirection, 0);
  atomic_store(&scrollSequence, 0);

  napi_value yes;
  napi_get_boolean(env, true, &yes);
  return yes;
}

static napi_value stopScrollMonitor(napi_env env, napi_callback_info info) {
  (void)info;
  if (scrollEventTap != NULL) {
    CGEventTapEnable(scrollEventTap, false);
    if (scrollEventSource != NULL) {
      CFRunLoopRemoveSource(CFRunLoopGetCurrent(), scrollEventSource, kCFRunLoopCommonModes);
      CFRelease(scrollEventSource);
      scrollEventSource = NULL;
    }
    CFRelease(scrollEventTap);
    scrollEventTap = NULL;
  }
  atomic_store(&lastScrollDirection, 0);
  atomic_store(&scrollSequence, 0);
  return undefinedValue(env);
}

static napi_value getScrollDirection(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value result;
  napi_create_object(env, &result);
  const int direction = atomic_load(&lastScrollDirection);
  napi_value directionValue;
  if (direction > 0) directionValue = stringValue(env, @"forward");
  else if (direction < 0) directionValue = stringValue(env, @"reverse");
  else napi_get_null(env, &directionValue);
  setProperty(env, result, "direction", directionValue);
  setProperty(env, result, "sequence", numberValue(env, (double)atomic_load(&scrollSequence)));
  return result;
}

/*
 * 按全局屏幕点找真正的滚动目标 PID。渲染层的窗口列表会过滤近全屏窗口，
 * 主进程必须按实际点击点再查一次 CoreGraphics，避免自动滚轮退回 HID 后被遮罩吞掉。
 */
static int32_t scrollTargetPidAtPoint(double x, double y) {
  CGPoint point = CGPointMake(x, y);
  CFArrayRef raw = CGWindowListCopyWindowInfo(
      kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
      kCGNullWindowID);
  if (raw == NULL) return 0;

  NSArray *windows = CFBridgingRelease(raw);
  int32_t bestPid = 0;
  double bestArea = DBL_MAX;
  const int32_t selfPid = (int32_t)getpid();

  for (NSDictionary *window in windows) {
    NSNumber *layer = window[(id)kCGWindowLayer];
    NSNumber *alpha = window[(id)kCGWindowAlpha];
    if (layer.integerValue != 0 || alpha.doubleValue <= 0) continue;

    NSNumber *pidNumber = window[(id)kCGWindowOwnerPID];
    int32_t pid = pidNumber.intValue;
    if (pid <= 0 || pid == selfPid) continue;

    NSDictionary *bounds = window[(id)kCGWindowBounds];
    CGRect rect = CGRectZero;
    if (bounds == nil ||
        !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bounds, &rect) ||
        !CGRectContainsPoint(rect, point)) {
      continue;
    }
    const double area = rect.size.width * rect.size.height;
    if (area < bestArea) {
      bestArea = area;
      bestPid = pid;
    }
  }
  return bestPid;
}

static napi_value getScrollTargetPid(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  double x = 0;
  double y = 0;
  if (argc != 2 ||
      napi_get_value_double(env, argv[0], &x) != napi_ok ||
      napi_get_value_double(env, argv[1], &y) != napi_ok ||
      !isfinite(x) || !isfinite(y)) {
    napi_throw_type_error(env, NULL, "invalid scroll target point");
    return undefinedValue(env);
  }
  return numberValue(env, (double)scrollTargetPidAtPoint(x, y));
}

/*
 * CGEvent 使用以主显示器左上角为原点的全局显示器逻辑坐标（DIP），
 * 与 Electron screen 的显示器 bounds 坐标一致；仅投递滚轮，不改变鼠标位置或焦点。
 * up=false（默认）投递向下滚轮，up=true 投递向上滚轮，供向上自动采集复用同一闭环。
 */
static napi_value sendScrollAt(napi_env env, napi_callback_info info) {
  size_t argc = 5;
  napi_value argv[5];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  double x = 0;
  double y = 0;
  double pixels = 0;
  int32_t targetPid = 0;
  bool up = false;
  if (argc < 3 || argc > 5 ||
      napi_get_value_double(env, argv[0], &x) != napi_ok ||
      napi_get_value_double(env, argv[1], &y) != napi_ok ||
      napi_get_value_double(env, argv[2], &pixels) != napi_ok ||
      !isfinite(x) || !isfinite(y) || !isfinite(pixels) ||
      pixels < 1 || pixels > 1200) {
    napi_throw_type_error(env, NULL, "invalid scroll position or pixels (1..1200)");
    return undefinedValue(env);
  }
  if (argc == 4) {
    napi_valuetype pidType;
    if (napi_typeof(env, argv[3], &pidType) == napi_ok &&
        pidType != napi_undefined && pidType != napi_null) {
      if (napi_get_value_int32(env, argv[3], &targetPid) != napi_ok || targetPid <= 0) {
        napi_throw_type_error(env, NULL, "invalid target process id");
        return undefinedValue(env);
      }
    }
  }
  if (argc == 5) {
    napi_valuetype upType;
    if (napi_typeof(env, argv[4], &upType) == napi_ok && upType == napi_boolean) {
      napi_get_value_bool(env, argv[4], &up);
    }
  }

  CGPoint point = CGPointMake(x, y);
  uint32_t displayCount = 0;
  CGDirectDisplayID displayId = kCGNullDirectDisplay;
  if (CGGetDisplaysWithPoint(point, 1, &displayId, &displayCount) != kCGErrorSuccess ||
      displayCount == 0) {
    napi_throw_type_error(env, NULL, "scroll position is outside the displays");
    return undefinedValue(env);
  }

  if (!AXIsProcessTrusted()) {
    // 静默拒绝：不弹系统授权框。旧授权记录的 csreq 与当前签名不匹配时
    // （覆盖安装后常见），弹窗只会反复打扰用户；由上层给出可操作的引导。
    napi_throw_error(
        env,
        NULL,
        "辅助功能授权记录与当前签名或版本不匹配，请删除旧的 SnipMate 条目并重新添加当前应用后重启");
    return undefinedValue(env);
  }

  // Quartz 约定：delta < 0 向下（内容上移），delta > 0 向上（内容下移）。
  const int32_t delta = (int32_t)lround(pixels);
  CGEventRef scroll = CGEventCreateScrollWheelEvent(
      NULL, kCGScrollEventUnitPixel, 1, up ? delta : -delta);
  if (scroll == NULL) {
    napi_throw_error(env, NULL, "无法创建 macOS 滚轮事件");
    return undefinedValue(env);
  }
  CGEventSetLocation(scroll, point);
  if (targetPid > 0) {
    // 全屏截图遮罩在最上层；直接投递到目标应用，避免滚轮被遮罩或前台应用吞掉。
    CGEventPostToPid((pid_t)targetPid, scroll);
  } else {
    CGEventPost(kCGHIDEventTap, scroll);
  }
  CFRelease(scroll);

  // CGEventPost 不报告目标窗口是否消费事件；上层从下一帧判断真实位移。
  napi_value posted;
  napi_get_boolean(env, true, &posted);
  return posted;
}

/* 静默查询辅助功能信任状态（不弹系统框），供上层在点击前给出引导。 */
static napi_value isAccessibilityTrusted(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value result;
  napi_get_boolean(env, AXIsProcessTrusted() ? true : false, &result);
  return result;
}

static napi_value init(napi_env env, napi_value exports) {
  napi_property_descriptor properties[] = {
    { "listWindows", NULL, listWindows, NULL, NULL, NULL, napi_default, NULL },
    { "captureDisplay", NULL, captureDisplay, NULL, NULL, NULL, napi_default, NULL },
    { "captureDisplayAsync", NULL, captureDisplayAsync, NULL, NULL, NULL, napi_default, NULL },
    { "captureDisplayBelowWindow", NULL, captureDisplayBelowWindow, NULL, NULL, NULL, napi_default, NULL },
    { "captureDisplayBelowWindowAsync", NULL, captureDisplayBelowWindowAsync, NULL, NULL, NULL, napi_default, NULL },
    { "captureRegionBelowWindowAsync", NULL, captureRegionBelowWindowAsync, NULL, NULL, NULL, napi_default, NULL },
    { "recognizeTextAsync", NULL, recognizeTextAsync, NULL, NULL, NULL, napi_default, NULL },
    { "sendScrollAt", NULL, sendScrollAt, NULL, NULL, NULL, napi_default, NULL },
    { "startScrollMonitor", NULL, startScrollMonitor, NULL, NULL, NULL, napi_default, NULL },
    { "stopScrollMonitor", NULL, stopScrollMonitor, NULL, NULL, NULL, napi_default, NULL },
    { "getScrollDirection", NULL, getScrollDirection, NULL, NULL, NULL, napi_default, NULL },
    { "getScrollTargetPid", NULL, getScrollTargetPid, NULL, NULL, NULL, napi_default, NULL },
    { "isAccessibilityTrusted", NULL, isAccessibilityTrusted, NULL, NULL, NULL, napi_default, NULL }
  };
  napi_define_properties(env, exports, 13, properties);
  return exports;
}

NAPI_MODULE(snipmate_native, init)
