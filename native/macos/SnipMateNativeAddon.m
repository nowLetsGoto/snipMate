#import <Foundation/Foundation.h>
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

static napi_value init(napi_env env, napi_value exports) {
  napi_property_descriptor properties[] = {
    { "listWindows", NULL, listWindows, NULL, NULL, NULL, napi_default, NULL },
    { "captureDisplay", NULL, captureDisplay, NULL, NULL, NULL, napi_default, NULL }
  };
  napi_define_properties(env, exports, 2, properties);
  return exports;
}

NAPI_MODULE(snipmate_native, init)
