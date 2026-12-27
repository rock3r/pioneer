// Controls one macOS app for `pioneer ui-critique` through Accessibility and ScreenCaptureKit.
// Pioneer compiles this file when a critique starts. Every command prints one JSON object.
import AppKit
import ApplicationServices
import ScreenCaptureKit

struct Failure: Error { let message: String }

let maximumNodes = 1500
let arguments = Array(CommandLine.arguments.dropFirst())

func option(_ name: String) -> String? {
  guard let index = arguments.firstIndex(of: "--\(name)"), index + 1 < arguments.count else { return nil }
  return arguments[index + 1]
}
func required(_ name: String) throws -> String {
  guard let value = option(name) else { throw Failure(message: "--\(name) is required") }
  return value
}
func number(_ name: String) throws -> Double {
  guard let value = Double(try required(name)), value.isFinite else { throw Failure(message: "--\(name) must be a number") }
  return value
}
func emit(_ value: [String: Any]) throws {
  let data = try JSONSerialization.data(withJSONObject: value)
  FileHandle.standardOutput.write(data + Data("\n".utf8))
}
func wait(_ milliseconds: Int) async { try? await Task.sleep(for: .milliseconds(milliseconds)) }

// MARK: Accessibility

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
  var value: CFTypeRef?
  return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}
func element(_ parent: AXUIElement, _ name: String) -> AXUIElement? {
  guard let value = attribute(parent, name), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
  return (value as! AXUIElement)
}
func elements(_ parent: AXUIElement, _ name: String) -> [AXUIElement] { attribute(parent, name) as? [AXUIElement] ?? [] }
func string(_ element: AXUIElement, _ name: String) -> String { attribute(element, name) as? String ?? "" }
func flag(_ element: AXUIElement, _ name: String) -> Bool? { attribute(element, name) as? Bool }
func role(_ element: AXUIElement) -> String { string(element, "AXRole") }
func frame(_ element: AXUIElement) -> CGRect {
  var origin = CGPoint.zero
  var size = CGSize.zero
  if let value = attribute(element, "AXPosition"), CFGetTypeID(value) == AXValueGetTypeID() { AXValueGetValue(value as! AXValue, .cgPoint, &origin) }
  if let value = attribute(element, "AXSize"), CFGetTypeID(value) == AXValueGetTypeID() { AXValueGetValue(value as! AXValue, .cgSize, &size) }
  return CGRect(origin: origin, size: size)
}
func actions(_ element: AXUIElement) -> [String] {
  var names: CFArray?
  AXUIElementCopyActionNames(element, &names)
  return names as? [String] ?? []
}
func settable(_ element: AXUIElement, _ name: String) -> Bool {
  var result = DarwinBoolean(false)
  return AXUIElementIsAttributeSettable(element, name as CFString, &result) == .success && result.boolValue
}
func json(_ rect: CGRect) -> [String: Double] {
  ["x": rect.minX, "y": rect.minY, "width": rect.width, "height": rect.height]
}
/// Opening a menu blocks the caller until the menu closes, so a timeout is a success here.
func perform(_ element: AXUIElement, _ action: String) throws {
  AXUIElementSetMessagingTimeout(element, 1.5)
  let result = AXUIElementPerformAction(element, action as CFString)
  guard result == .success || result == .cannotComplete else {
    // A button that closes its own alert is gone before the call returns, and macOS calls that an error.
    for _ in 0..<4 {
      var kind: CFTypeRef?
      if AXUIElementCopyAttributeValue(element, "AXRole" as CFString, &kind) != .success { return }
      usleep(150_000)
    }
    throw Failure(message: "The app refused \(action) (\(result.rawValue))")
  }
}
func assign(_ element: AXUIElement, _ name: String, _ value: CFTypeRef) throws {
  let result = AXUIElementSetAttributeValue(element, name as CFString, value)
  guard result == .success else { throw Failure(message: "The app refused a new \(name) (\(result.rawValue))") }
}

// MARK: The app

typealias Window = (id: CGWindowID, frame: CGRect, layer: Int, name: String)

struct Target {
  let app: NSRunningApplication
  let ax: AXUIElement
  var pid: pid_t { app.processIdentifier }

  init() throws {
    guard let pid = pid_t(try required("pid")), let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated else {
      throw Failure(message: "The app is not running")
    }
    // A process ID can be reused after the app quits.
    if let bundle = option("bundle"), app.bundleIdentifier != bundle { throw Failure(message: "The app is not running") }
    self.app = app
    ax = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(ax, 5)
  }

  var statusItem: AXUIElement? { element(ax, "AXExtrasMenuBar").flatMap { elements($0, "AXChildren").first } }

  /// macOS lists a menu bar strip for each display as a window of the active app.
  func isMenuBar(_ rect: CGRect) -> Bool {
    var displays = [CGDirectDisplayID](repeating: 0, count: 16)
    var count: UInt32 = 0
    CGGetActiveDisplayList(16, &displays, &count)
    return rect.height <= 60 && displays.prefix(Int(count)).map(CGDisplayBounds).contains {
      $0.minX == rect.minX && $0.minY == rect.minY && $0.width == rect.width
    }
  }

  /// The app's visible windows, front to back.
  func windows(onScreen: Bool = true) -> [Window] {
    let list = CGWindowListCopyWindowInfo(onScreen ? [.optionOnScreenOnly] : [.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []
    return list.compactMap { entry in
      guard entry[kCGWindowOwnerPID as String] as? pid_t == pid,
        let id = entry[kCGWindowNumber as String] as? CGWindowID,
        let bounds = entry[kCGWindowBounds as String] as? NSDictionary,
        let rect = CGRect(dictionaryRepresentation: bounds),
        entry[kCGWindowAlpha as String] as? Double ?? 1 > 0, rect.width >= 40, rect.height >= 20,
        !isMenuBar(rect)
      else { return nil }
      return (id, rect, entry[kCGWindowLayer as String] as? Int ?? 0, entry[kCGWindowName as String] as? String ?? "")
    }
  }

  /// Popovers, menus and sheets have their own window but hang below another element.
  func surfaces() -> [(path: String, element: AXUIElement)] {
    var found: [(String, AXUIElement)] = []
    var visited = 0
    func visit(_ node: AXUIElement, _ path: String, _ depth: Int) {
      visited += 1
      if depth > 40 || visited > maximumNodes { return }
      if ["AXWindow", "AXSheet", "AXPopover", "AXMenu", "AXDrawer"].contains(role(node)) { found.append((path, node)) }
      for (index, child) in elements(node, "AXChildren").enumerated() { visit(child, "\(path).\(index)", depth + 1) }
    }
    if let item = statusItem { visit(item, "s", 0) }
    for (index, window) in elements(ax, "AXWindows").enumerated() { visit(window, "w\(index)", 0) }
    return found
  }

  /// True when no window is visible, but one may be on another desktop. Closed windows look the same.
  var isElsewhere: Bool {
    windows().isEmpty && windows(onScreen: false).contains { $0.layer == 0 && $0.frame.height > 60 }
  }

  /// Gives the person time to come back to the desktop that shows the app.
  func waitUntilVisible() async {
    // A menu bar app with a closed window needs its item pressed instead.
    for _ in 0..<(statusItem == nil ? 20 : 6) where isElsewhere { await wait(500) }
  }

  /// The window to work with: one that opened since the choice, then the chosen one, then the front
  /// window that Accessibility also knows.
  func front() -> Window? {
    let visible = windows()
    if let chosen = option("window-id").flatMap(CGWindowID.init) {
      let known = Set((option("known") ?? "").split(separator: ",").compactMap { CGWindowID($0) })
      if let opened = visible.first(where: { !known.contains($0.id) && surface(at: $0.frame) != nil }) { return opened }
      if let match = visible.first(where: { $0.id == chosen }) { return match }
    }
    return visible.first { surface(at: $0.frame) != nil } ?? visible.first
  }

  func surface(at rect: CGRect) -> (path: String, element: AXUIElement)? {
    func distance(_ other: CGRect) -> CGFloat {
      abs(other.minX - rect.minX) + abs(other.minY - rect.minY) + abs(other.maxX - rect.maxX) + abs(other.maxY - rect.maxY)
    }
    // A popover's window is a little larger than its content, because it includes the arrow.
    let all = surfaces()
    if let match = all.map({ ($0, distance(frame($0.element))) }).filter({ $0.1 < 80 }).min(by: { $0.1 < $1.1 }) { return match.0 }
    // The window of an open menu has a wide clear margin on every side.
    return all.first {
      let menu = frame($0.element)
      return role($0.element) == "AXMenu" && rect.contains(menu) && abs(menu.midX - rect.midX) < 20 && abs(menu.midY - rect.midY) < 20
    }
  }

  func resolve(_ path: String) throws -> AXUIElement {
    let parts = path.split(separator: ".").map(String.init)
    var node: AXUIElement?
    if parts.first == "s" { node = statusItem }
    else if parts.first == "m" { node = element(ax, "AXMenuBar") }
    else if let first = parts.first, first.hasPrefix("w"), let index = Int(first.dropFirst()) {
      let windows = elements(ax, "AXWindows")
      node = windows.indices.contains(index) ? windows[index] : nil
    }
    for part in parts.dropFirst() {
      guard let current = node, let index = Int(part) else { break }
      let children = elements(current, "AXChildren")
      node = children.indices.contains(index) ? children[index] : nil
    }
    let expectedRole = option("role")
    let expectedLabel = option("label")
    if let node, expectedRole == nil || role(node) == expectedRole, expectedLabel == nil || label(node) == expectedLabel { return node }
    // Positions shift when windows reorder or a view is rebuilt. A name that is still unique finds the control.
    if let expectedRole, let expectedLabel, !expectedLabel.isEmpty, parts.first?.hasPrefix("w") == true {
      if let match = onlyElement(named: expectedLabel, role: expectedRole) { return match }
    }
    throw Failure(message: node == nil ? "That element is gone. Look again." : "The screen changed. Look again.")
  }

  /// The one element with this role and label in the app's windows. Nil if there are others, or if the
  /// search had to stop early and cannot know.
  func onlyElement(named name: String, role expected: String) -> AXUIElement? {
    var found: [AXUIElement] = []
    var visited = 0
    var complete = true
    func visit(_ node: AXUIElement, _ depth: Int) {
      visited += 1
      if depth > 40 || visited > maximumNodes {
        complete = false
        return
      }
      if role(node) == expected, label(node) == name { found.append(node) }
      elements(node, "AXChildren").forEach { visit($0, depth + 1) }
    }
    elements(ax, "AXWindows").forEach { visit($0, 0) }
    return complete && found.count == 1 ? found[0] : nil
  }
}

func label(_ node: AXUIElement) -> String {
  for name in ["AXTitle", "AXDescription"] {
    let value = string(node, name)
    if !value.isEmpty { return value }
  }
  if let title = element(node, "AXTitleUIElement") {
    let value = string(title, "AXValue")
    return value.isEmpty ? string(title, "AXTitle") : value
  }
  return ""
}

func describe(_ node: AXUIElement, _ path: String) -> [String: Any] {
  let kind = role(node)
  let subrole = string(node, "AXSubrole")
  var result: [String: Any] = [
    "path": path, "role": kind, "subrole": subrole, "label": label(node),
    "frame": json(frame(node)), "actions": actions(node),
    "enabled": flag(node, "AXEnabled") ?? true, "focused": flag(node, "AXFocused") ?? false,
    "selected": flag(node, "AXSelected") ?? false,
  ]
  let help = string(node, "AXHelp")
  if !help.isEmpty { result["help"] = help }
  // The value of a password field never leaves this process.
  if subrole != "AXSecureTextField", let value = attribute(node, "AXValue") {
    if let text = value as? String { result["value"] = String(text.prefix(400)) }
    else if let amount = value as? NSNumber { result["value"] = amount.doubleValue }
  }
  if kind == "AXRow" { result["selectable"] = settable(node, "AXSelected") }
  return result
}

func menuCommands(_ target: Target) -> [[String: Any]] {
  // An app without a Dock icon shows no menu bar, so people cannot reach these commands.
  guard target.app.activationPolicy == .regular, let bar = element(target.ax, "AXMenuBar") else { return [] }
  var found: [[String: Any]] = []
  let menus = elements(bar, "AXChildren")
  for (index, menu) in menus.enumerated() where index > 0 && !["Edit", "Window", "Help"].contains(string(menu, "AXTitle")) {
    for (level, list) in elements(menu, "AXChildren").enumerated() {
      for (position, item) in elements(list, "AXChildren").enumerated() {
        let title = string(item, "AXTitle")
        if title.isEmpty || !elements(item, "AXChildren").isEmpty { continue }
        if ["Quit", "Hide", "Show All"].contains(where: title.hasPrefix) { continue }
        found.append([
          "path": "m.\(index).\(level).\(position)", "role": role(item), "label": title,
          "menu": string(menu, "AXTitle"), "key": string(item, "AXMenuItemCmdChar"),
          "enabled": flag(item, "AXEnabled") ?? true,
        ])
      }
    }
  }
  return Array(found.prefix(40))
}

// MARK: Commands

func launch() async throws {
  guard AXIsProcessTrusted() else {
    throw Failure(message: "Allow your terminal app in System Settings > Privacy & Security > Accessibility, then restart it")
  }
  guard CGPreflightScreenCaptureAccess() else {
    throw Failure(message: "Allow your terminal app in System Settings > Privacy & Security > Screen & System Audio Recording, then restart it")
  }
  let name = try required("app")
  let url = name.hasPrefix("/") ? URL(fileURLWithPath: name) : NSWorkspace.shared.urlForApplication(withBundleIdentifier: name)
  guard let url, Bundle(url: url)?.bundleIdentifier != nil else { throw Failure(message: "\(name) is not an installed app") }
  let configuration = NSWorkspace.OpenConfiguration()
  configuration.activates = false
  configuration.addsToRecentItems = false
  // The person's own copy of the app keeps running and is never touched.
  configuration.createsNewApplicationInstance = true
  if let index = arguments.firstIndex(of: "--") { configuration.arguments = Array(arguments[(index + 1)...]) }
  let app = try await NSWorkspace.shared.openApplication(at: url, configuration: configuration)
  let ax = AXUIElementCreateApplication(app.processIdentifier)
  var item: AXUIElement?
  var hasWindow = false
  for _ in 0..<40 {
    await wait(250)
    if app.isTerminated { break }
    hasWindow = !elements(ax, "AXWindows").isEmpty
    item = element(ax, "AXExtrasMenuBar").flatMap { elements($0, "AXChildren").first }
    if hasWindow || item != nil { break }
  }
  try emit(["pid": Int(app.processIdentifier), "bundle": app.bundleIdentifier ?? "", "running": !app.isTerminated, "window": hasWindow, "statusItem": item != nil])
}

func quit() async throws {
  guard let target = try? Target() else { return try emit([:]) }
  target.app.terminate()
  for _ in 0..<12 where !target.app.isTerminated { await wait(250) }
  if !target.app.isTerminated { target.app.forceTerminate() }
  try emit([:])
}

/// Panels can be mostly clear. Without a backdrop, dark text would sit on black in some viewers.
func opaque(_ image: CGImage) -> CGImage {
  let size = CGRect(x: 0, y: 0, width: image.width, height: image.height)
  guard let space = CGColorSpace(name: CGColorSpace.sRGB),
    let context = CGContext(
      data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0, space: space,
      bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
  else { return image }
  context.setFillColor(CGColor(gray: 0.5, alpha: 1))
  context.fill(size)
  context.draw(image, in: size)
  return context.makeImage() ?? image
}

/// The capture service refuses requests now and then on a busy machine.
func patiently<T>(_ request: () async throws -> T) async throws -> T {
  for _ in 0..<2 {
    do { return try await request() } catch { await wait(600) }
  }
  return try await request()
}

func capture() async throws {
  let target = try Target()
  await target.waitUntilVisible()
  let item = target.statusItem
  var result: [String: Any] = ["windows": 0, "nodes": [], "commands": menuCommands(target)]
  if let item { result["statusItem"] = describe(item, "s") }
  guard let front = target.front() else {
    // A window on another desktop is still listed, but it can be neither read nor captured.
    result["elsewhere"] = target.isElsewhere
    return try emit(result)
  }
  let visible = target.windows()
  result["windows"] = visible.count
  result["windowId"] = String(front.id)
  result["open"] = visible.map { window -> [String: Any] in
    let surface = target.surface(at: window.frame)?.element
    let kind = surface.map(role) ?? ""
    let fallback = kind == "AXSheet" ? "Sheet" : kind == "AXPopover" ? "Popover" : ""
    let title = window.name.isEmpty ? surface.map(label) ?? "" : window.name
    return ["id": String(window.id), "title": title.isEmpty ? fallback : title]
  }
  result["frame"] = json(front.frame)
  let content = try await patiently { try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true) }
  guard let window = content.windows.first(where: { $0.windowID == front.id && $0.owningApplication?.processID == target.pid }) else {
    throw Failure(message: "The front window closed during the capture. Look again.")
  }
  let filter = SCContentFilter(desktopIndependentWindow: window)
  let configuration = SCStreamConfiguration()
  configuration.width = Int(filter.contentRect.width * CGFloat(filter.pointPixelScale))
  configuration.height = Int(filter.contentRect.height * CGFloat(filter.pointPixelScale))
  configuration.showsCursor = false
  configuration.ignoreShadowsSingleWindow = true
  // A popover and its parent would otherwise be squeezed into one picture.
  configuration.includeChildWindows = false
  var image = try await patiently {
    try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
  }
  var surface = target.surface(at: front.frame)
  for _ in 0..<5 where surface == nil {
    // A menu or window that just opened can be on screen before Accessibility lists it.
    await wait(200)
    surface = target.surface(at: front.frame)
  }
  if let surface, role(surface.element) == "AXMenu" {
    // Leave out the clear margin, which would make the menu tiny.
    let area = frame(surface.element).insetBy(dx: -12, dy: -12).intersection(front.frame)
    let scale = CGFloat(image.width) / front.frame.width
    let crop = area.offsetBy(dx: -front.frame.minX, dy: -front.frame.minY)
      .applying(CGAffineTransform(scaleX: scale, y: scale))
    if let cropped = image.cropping(to: crop) {
      image = cropped
      result["frame"] = json(area)
    }
    result["menu"] = true
  }
  guard let png = NSBitmapImageRep(cgImage: opaque(image)).representation(using: .png, properties: [:]) else {
    throw Failure(message: "The window could not be captured")
  }
  try png.write(to: URL(fileURLWithPath: try required("out")))
  if let surface {
    var nodes: [[String: Any]] = []
    func visit(_ node: AXUIElement, _ path: String, _ depth: Int) {
      if depth > 40 || nodes.count >= maximumNodes { return }
      let kind = role(node)
      if kind == "AXScrollBar" || (depth > 0 && kind == "AXMenu") { return }
      nodes.append(describe(node, path))
      for (index, child) in elements(node, "AXChildren").enumerated() { visit(child, "\(path).\(index)", depth + 1) }
    }
    visit(surface.element, surface.path, 0)
    result["nodes"] = nodes
  }
  try emit(result)
}

func press() async throws {
  let target = try Target()
  await target.waitUntilVisible()
  let node = try target.resolve(try required("path"))
  let available = actions(node)
  if let action = ["AXPress", "AXPick", "AXConfirm"].first(where: available.contains), !role(node).hasPrefix("AXText") {
    try perform(node, action)
  } else if role(node) == "AXRow" || settable(node, "AXSelected") {
    try assign(node, "AXSelected", kCFBooleanTrue)
  } else if settable(node, "AXFocused") {
    try assign(node, "AXFocused", kCFBooleanTrue)
  } else {
    return try emit(["done": false])
  }
  try emit(["done": true])
}

/// Presses whatever Accessibility finds at a point of the app, even in a covered window.
func pressAt() async throws {
  let target = try Target()
  var hit: AXUIElement?
  guard AXUIElementCopyElementAtPosition(target.ax, Float(try number("x")), Float(try number("y")), &hit) == .success else {
    return try emit(["done": false])
  }
  var node = hit
  // Text inside a button is hit first. Go up a little, but never as far as a whole window.
  for _ in 0..<4 {
    guard let current = node, !["AXWindow", "AXSheet", "AXApplication", "AXToolbar"].contains(role(current)) else { break }
    if actions(current).contains("AXPress") {
      // macOS gives window titles a press action that does nothing.
      if role(current) == "AXStaticText" { break }
      try perform(current, "AXPress")
      return try emit(["done": true])
    }
    node = element(current, "AXParent")
  }
  try emit(["done": false])
}

func keyboard() async throws {
  let target = try Target()
  let source = CGEventSource(stateID: .privateState)
  func post(_ code: CGKeyCode, _ text: String?, _ flags: CGEventFlags) {
    for down in [true, false] {
      guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { continue }
      event.flags = flags
      if let text {
        let units = Array(text.utf16)
        event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
      }
      event.postToPid(target.pid)
    }
  }
  if let text = option("text") {
    for character in text {
      post(0, String(character), [])
      await wait(12)
    }
  } else {
    guard let code = CGKeyCode(try required("code")) else { throw Failure(message: "--code is invalid") }
    post(code, nil, arguments.contains("--shift") ? .maskShift : [])
  }
  try emit([:])
}

/// Moves the nearest scroll area through its scroll bar, which works in a background window.
func scroll() async throws {
  let target = try Target()
  let horizontal = arguments.contains("--horizontal")
  let distance = try number("distance")
  let bar = horizontal ? "AXHorizontalScrollBar" : "AXVerticalScrollBar"
  var candidates: [AXUIElement] = []
  if let path = option("path") {
    var node: AXUIElement? = try target.resolve(path)
    while let current = node, role(current) != "AXApplication" {
      if role(current) == "AXScrollArea" { candidates.append(current) }
      node = element(current, "AXParent")
    }
  }
  if candidates.isEmpty, let front = target.front(), let surface = target.surface(at: front.frame) {
    func visit(_ node: AXUIElement, _ depth: Int) {
      if depth > 40 { return }
      if role(node) == "AXScrollArea" { candidates.append(node) }
      elements(node, "AXChildren").forEach { visit($0, depth + 1) }
    }
    visit(surface.element, 0)
    candidates.sort { frame($0).width * frame($0).height > frame($1).width * frame($1).height }
  }
  for area in candidates {
    guard let control = element(area, bar), let value = attribute(control, "AXValue") as? NSNumber else { continue }
    let visible = horizontal ? frame(area).width : frame(area).height
    let content = elements(area, "AXContents").map { horizontal ? frame($0).width : frame($0).height }.max() ?? 0
    let range = content > visible ? content - visible : visible * 2
    let next = min(1, max(0, value.doubleValue + distance / Double(range)))
    try assign(control, "AXValue", next as CFNumber)
    return try emit(["moved": abs(next - value.doubleValue) > 0.0001])
  }
  try emit(["moved": false])
}

func slide() async throws {
  let node = try Target().resolve(try required("path"))
  guard let low = attribute(node, "AXMinValue") as? NSNumber, let high = attribute(node, "AXMaxValue") as? NSNumber else {
    throw Failure(message: "That slider does not report its range")
  }
  let fraction = min(1, max(0, try number("fraction")))
  try assign(node, "AXValue", (low.doubleValue + (high.doubleValue - low.doubleValue) * fraction) as CFNumber)
  try emit([:])
}

/// Identifies a window across launches.
func windowName(_ window: AXUIElement) -> String {
  let identifier = string(window, "AXIdentifier")
  return identifier.isEmpty ? string(window, "AXTitle") : identifier
}

func resize() async throws {
  let target = try Target()
  let wanted = option("window")
  let resizable = elements(target.ax, "AXWindows").filter {
    string($0, "AXSubrole") == "AXStandardWindow" && settable($0, "AXSize") && (wanted == nil || windowName($0) == wanted)
  }
  // Prefer the window that the reviewer is looking at.
  let shown = target.front().map(\.frame)
  guard let window = resizable.first(where: { frame($0) == shown }) ?? resizable.first else {
    throw Failure(message: "The app has no window that can be resized")
  }
  let previous = frame(window)
  var size = CGSize(width: try number("width"), height: try number("height"))
  guard let value = AXValueCreate(.cgSize, &size) else { throw Failure(message: "The size is invalid") }
  try assign(window, "AXSize", value)
  await wait(300)
  try emit(["previous": json(previous), "window": windowName(window)])
}

/// Uses the person's real pointer. Pioneer calls it only after they allow that.
func pointer() async throws {
  let target = try Target()
  let from = CGPoint(x: try number("x"), y: try number("y"))
  let to = option("to-x") == nil ? from : CGPoint(x: try number("to-x"), y: try number("to-y"))
  let duration = try number("duration")
  target.app.activate()
  await wait(300)
  let system = AXUIElementCreateSystemWide()
  for point in [from, to] {
    var hit: AXUIElement?
    var owner: pid_t = 0
    guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &hit) == .success, let hit,
      AXUIElementGetPid(hit, &owner) == .success, owner == target.pid
    else { throw Failure(message: "Another window covers that point") }
  }
  let previous = CGEvent(source: nil)?.location
  func post(_ type: CGEventType, _ point: CGPoint) {
    CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
  }
  post(.mouseMoved, from)
  await wait(60)
  post(.leftMouseDown, from)
  if from == to {
    await wait(Int(duration))
  } else {
    let steps = max(2, Int(duration / 16))
    for step in 1...steps {
      let part = CGFloat(step) / CGFloat(steps)
      post(.leftMouseDragged, CGPoint(x: from.x + (to.x - from.x) * part, y: from.y + (to.y - from.y) * part))
      await wait(16)
    }
  }
  post(.leftMouseUp, to)
  if let previous { post(.mouseMoved, previous) }
  try emit([:])
}

final class Recorder: NSObject, SCRecordingOutputDelegate {
  let started = AsyncStream<Bool>.makeStream()
  let finished = AsyncStream<Bool>.makeStream()
  func recordingOutputDidStartRecording(_ output: SCRecordingOutput) { started.continuation.yield(true) }
  func recordingOutputDidFinishRecording(_ output: SCRecordingOutput) { finished.continuation.yield(true) }
  func recordingOutput(_ output: SCRecordingOutput, didFailWithError error: any Error) {
    started.continuation.yield(false)
    finished.continuation.yield(false)
  }
}

/// Records only this app's windows, inside the front window's frame, until stdin closes.
func record() async throws {
  let target = try Target()
  guard let front = target.front() else { throw Failure(message: "The app has no open window") }
  let content = try await patiently { try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true) }
  let middle = CGPoint(x: front.frame.midX, y: front.frame.midY)
  guard let app = content.applications.first(where: { $0.processID == target.pid }),
    let display = content.displays.first(where: { $0.frame.contains(middle) })
  else { throw Failure(message: "The app is not on a display") }
  let filter = SCContentFilter(display: display, including: [app], exceptingWindows: [])
  let area = front.frame.intersection(display.frame)
  let configuration = SCStreamConfiguration()
  configuration.sourceRect = area.offsetBy(dx: -display.frame.minX, dy: -display.frame.minY)
  // Video encoders need even dimensions.
  configuration.width = max(2, Int(area.width) / 2 * 2)
  configuration.height = max(2, Int(area.height) / 2 * 2)
  configuration.minimumFrameInterval = CMTime(value: 1, timescale: 60)
  configuration.showsCursor = false
  let recorder = Recorder()
  let output = SCRecordingOutputConfiguration()
  output.outputURL = URL(fileURLWithPath: try required("out"))
  output.outputFileType = .mp4
  let stream = SCStream(filter: filter, configuration: configuration, delegate: nil)
  try stream.addRecordingOutput(SCRecordingOutput(configuration: output, delegate: recorder))
  try await stream.startCapture()
  for await ok in recorder.started.stream {
    guard ok else { throw Failure(message: "The recording could not start") }
    break
  }
  try emit(["recording": true])
  await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
    Thread.detachNewThread {
      while readLine() != nil {}
      done.resume()
    }
  }
  try await stream.stopCapture()
  for await ok in recorder.finished.stream {
    guard ok else { throw Failure(message: "The recording failed") }
    break
  }
  try emit([:])
}

@main struct Helper {
  static func main() async {
    do {
      switch arguments.first {
      case "launch": try await launch()
      case "quit": try await quit()
      case "capture": try await capture()
      case "press": try await press()
      case "press-at": try await pressAt()
      case "keyboard": try await keyboard()
      case "scroll": try await scroll()
      case "slide": try await slide()
      case "resize": try await resize()
      case "pointer": try await pointer()
      case "record": try await record()
      default: throw Failure(message: "Unknown command")
      }
    } catch {
      let message = (error as? Failure)?.message ?? error.localizedDescription
      FileHandle.standardError.write(Data("\(message)\n".utf8))
      exit(1)
    }
  }
}
