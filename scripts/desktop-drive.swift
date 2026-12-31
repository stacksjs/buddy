import AppKit
import ApplicationServices
import CoreGraphics

let arguments = Array(CommandLine.arguments.dropFirst())
guard arguments.count >= 2 else { exit(1) }

if arguments[0] == "launch" {
    let bundle = URL(fileURLWithPath: arguments[1])
    let options = NSWorkspace.OpenConfiguration()
    options.arguments = Array(arguments.dropFirst(2))
    options.createsNewApplicationInstance = true
    NSWorkspace.shared.openApplication(at: bundle, configuration: options) { app, error in
        if let app {
            print(app.processIdentifier)
            exit(0)
        }
        FileHandle.standardError.write(Data("\(error?.localizedDescription ?? "Craft did not launch")\n".utf8))
        exit(1)
    }
    RunLoop.main.run()
    exit(1)
}

if arguments[0] == "check-capture" {
    guard let data = FileManager.default.contents(atPath: arguments[1]),
          let image = NSBitmapImageRep(data: data), image.pixelsWide > 300, image.pixelsHigh > 200 else { exit(1) }
    var colors = Set<Int>()
    // Ignore the window frame and controls so a black webview cannot pass.
    for y in stride(from: image.pixelsHigh / 8, to: image.pixelsHigh * 9 / 10, by: image.pixelsHigh / 60) {
        for x in stride(from: image.pixelsWide / 12, to: image.pixelsWide * 11 / 12, by: image.pixelsWide / 60) {
            guard let color = image.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB),
                  color.alphaComponent >= 0.9 else { continue }
            let red = Int(color.redComponent * 31)
            let green = Int(color.greenComponent * 31)
            let blue = Int(color.blueComponent * 31)
            colors.insert((red * 32 + green) * 32 + blue)
        }
    }
    exit(colors.count >= 4 ? 0 : 1)
}

guard let pid = Int32(arguments[1]), let application = NSRunningApplication(processIdentifier: pid) else { exit(1) }
func isForeground() -> Bool {
    return NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
}

func window() -> (id: Int, bounds: CGRect)? {
    let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    for info in windows where info[kCGWindowOwnerPID as String] as? Int32 == pid && info[kCGWindowLayer as String] as? Int == 0 {
        guard let id = info[kCGWindowNumber as String] as? Int,
              let dictionary = info[kCGWindowBounds as String] as? NSDictionary,
              let bounds = CGRect(dictionaryRepresentation: dictionary),
              bounds.width >= 400, bounds.height >= 300 else { continue }
        return (id, bounds)
    }
    return nil
}

switch arguments[0] {
case "window":
    guard let window = window() else { exit(1) }
    print(window.id)
case "foreground":
    if !isForeground() {
        _ = application.activate()
        Thread.sleep(forTimeInterval: 0.25)
    }
    guard isForeground() else { exit(1) }
case "quit":
    guard isForeground(), application.terminate() else { exit(1) }
case "check-text", "check-focus", "press-action":
    guard isForeground(), arguments.count > 2 else { exit(1) }
    let press = arguments[0] == "press-action"
    let focusOnly = arguments[0] == "check-focus"
    var remaining = Array(arguments.dropFirst(2))
    let root = AXUIElementCreateApplication(pid)
    var nodes = [root]
    if focusOnly {
        var focused: CFTypeRef?
        guard AXUIElementCopyAttributeValue(root, kAXFocusedUIElementAttribute as CFString, &focused) == .success,
              let focused, CFGetTypeID(focused) == AXUIElementGetTypeID() else { exit(1) }
        nodes = [focused as! AXUIElement]
    }
    while let node = nodes.popLast() {
        for attribute in [kAXTitleAttribute, kAXValueAttribute, kAXDescriptionAttribute] {
            var raw: CFTypeRef?
            if AXUIElementCopyAttributeValue(node, attribute as CFString, &raw) == .success, let value = raw as? String {
                if press {
                    if value == arguments[2], AXUIElementPerformAction(node, kAXPressAction as CFString) == .success { exit(0) }
                } else {
                    remaining.removeAll { value.localizedCaseInsensitiveContains($0) }
                }
            }
        }
        if remaining.isEmpty { exit(0) }
        if focusOnly { break }
        var children: CFTypeRef?
        if AXUIElementCopyAttributeValue(node, kAXChildrenAttribute as CFString, &children) == .success,
           let children = children as? [AXUIElement] {
            nodes.append(contentsOf: children.reversed())
        }
    }
    exit(1)
case "resize":
    guard isForeground(), arguments.count == 4,
          let width = Double(arguments[2]), let height = Double(arguments[3]) else { exit(1) }
    let ui = AXUIElementCreateApplication(pid)
    var focused: CFTypeRef?
    guard AXUIElementCopyAttributeValue(ui, kAXFocusedWindowAttribute as CFString, &focused) == .success,
          let focused, CFGetTypeID(focused) == AXUIElementGetTypeID() else { exit(1) }
    var size = CGSize(width: width, height: height)
    guard let value = AXValueCreate(.cgSize, &size),
          AXUIElementSetAttributeValue(focused as! AXUIElement, kAXSizeAttribute as CFString, value) == .success else { exit(1) }
case "focus-page", "focus-terminal":
    guard isForeground(), CGPreflightPostEventAccess(), let bounds = window()?.bounds else { exit(1) }
    let point = arguments[0] == "focus-terminal"
        ? CGPoint(x: bounds.maxX - 70, y: bounds.minY + bounds.height * 0.85)
        : CGPoint(x: bounds.midX, y: bounds.minY + bounds.height * 0.35)
    for type in [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
        guard isForeground(), let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left) else { exit(1) }
        event.post(tap: .cghidEventTap)
        Thread.sleep(forTimeInterval: 0.05)
    }
case "focus-next", "focus-previous":
    guard isForeground(), CGPreflightPostEventAccess() else { exit(1) }
    let reverse = arguments[0] == "focus-previous"
    func sendFocusKey() -> Bool {
        if reverse {
            guard let shift = CGEvent(keyboardEventSource: nil, virtualKey: 56, keyDown: true) else { return false }
            shift.type = .flagsChanged
            shift.flags = .maskShift
            shift.post(tap: .cghidEventTap)
        }
        defer {
            if reverse, let shift = CGEvent(keyboardEventSource: nil, virtualKey: 56, keyDown: false) {
                shift.type = .flagsChanged
                shift.flags = []
                shift.post(tap: .cghidEventTap)
            }
        }
        for down in [true, false] {
            guard isForeground(), let event = CGEvent(keyboardEventSource: nil, virtualKey: 97, keyDown: down) else { return false }
            if reverse { event.flags = .maskShift }
            event.post(tap: .cghidEventTap)
            Thread.sleep(forTimeInterval: 0.08)
        }
        return true
    }
    guard sendFocusKey() else { exit(1) }
case "toggle-terminal", "redraw-terminal", "enter":
    guard isForeground(), CGPreflightPostEventAccess() else { exit(1) }
    let redraw = arguments[0] == "redraw-terminal"
    let toggle = arguments[0] == "toggle-terminal"
    let key: CGKeyCode = redraw ? 40 : toggle ? 50 : 36
    for down in [true, false] {
        guard isForeground(), let event = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: down) else { exit(1) }
        if toggle { event.flags = .maskControl }
        if redraw { event.flags = .maskCommand }
        event.post(tap: .cghidEventTap)
        Thread.sleep(forTimeInterval: 0.05)
    }
default:
    exit(1)
}
