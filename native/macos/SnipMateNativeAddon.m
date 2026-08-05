#import <Foundation/Foundation.h>
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ImageIO/ImageIO.h>
#include <node_api.h>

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

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  CGImageRef image = CGDisplayCreateImage((CGDirectDisplayID)displayId);
#pragma clang diagnostic pop
  if (image == NULL) {
    napi_throw_error(env, NULL, "CGDisplayCreateImage failed");
    return undefinedValue(env);
  }

  return pngBufferFromImage(env, image);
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

  bool isBuffer = false;
  napi_is_buffer(env, argv[1], &isBuffer);
  void *bytes = NULL;
  size_t byteLength = 0;
  if (!isBuffer || napi_get_buffer_info(env, argv[1], &bytes, &byteLength) != napi_ok ||
      byteLength < sizeof(void *)) {
    napi_throw_type_error(env, NULL, "invalid native window handle");
    return undefinedValue(env);
  }

  void *nativePointer = NULL;
  memcpy(&nativePointer, bytes, sizeof(void *));
  if (nativePointer == NULL) {
    napi_throw_type_error(env, NULL, "empty native window handle");
    return undefinedValue(env);
  }

  id nativeObject = (__bridge id)nativePointer;
  NSWindow *window = nil;
  if ([nativeObject isKindOfClass:[NSWindow class]]) {
    window = (NSWindow *)nativeObject;
  } else if ([nativeObject isKindOfClass:[NSView class]]) {
    window = [(NSView *)nativeObject window];
  }
  if (window == nil || window.windowNumber <= 0) {
    napi_throw_error(env, NULL, "unable to resolve CGWindowID from native window handle");
    return undefinedValue(env);
  }

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  CGImageRef image = CGWindowListCreateImage(
      CGDisplayBounds((CGDirectDisplayID)displayId),
      kCGWindowListOptionOnScreenBelowWindow | kCGWindowListExcludeDesktopElements,
      (CGWindowID)window.windowNumber,
      kCGWindowImageDefault);
#pragma clang diagnostic pop
  if (image == NULL) {
    napi_throw_error(env, NULL, "CGWindowListCreateImage failed");
    return undefinedValue(env);
  }
  return pngBufferFromImage(env, image);
}

static napi_value init(napi_env env, napi_value exports) {
  napi_property_descriptor properties[] = {
    { "listWindows", NULL, listWindows, NULL, NULL, NULL, napi_default, NULL },
    { "captureDisplay", NULL, captureDisplay, NULL, NULL, NULL, napi_default, NULL },
    { "captureDisplayBelowWindow", NULL, captureDisplayBelowWindow, NULL, NULL, NULL, napi_default, NULL }
  };
  napi_define_properties(env, exports, 3, properties);
  return exports;
}

NAPI_MODULE(snipmate_native, init)
