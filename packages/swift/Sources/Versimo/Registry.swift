import Foundation

public let registryFormat = 1

private let registryKeys: Set<String> = ["$schema", "format", "registry", "updatedAt", "routes", "holders"]
private let routeKeys: Set<String> = ["path", "holder"]
private let holderKeys: Set<String> = ["holder", "module", "version", "props"]
private let registrySlug = try! NSRegularExpression(pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*\\z")
private let literalSegment = try! NSRegularExpression(pattern: "^[A-Za-z0-9._~-]+\\z")
private let paramSegment = try! NSRegularExpression(pattern: "^:[A-Za-z][A-Za-z0-9_]*\\z")

public struct RegistryRoute: Equatable, Sendable {
    public var path: String
    public var holder: String

    public init(path: String, holder: String) {
        self.path = path
        self.holder = holder
    }
}

public struct RegistryHolder: Equatable, Sendable {
    public var holder: String
    public var module: String
    public var version: String?
    public var props: [String: JSONValue]

    public init(holder: String, module: String, version: String? = nil, props: [String: JSONValue] = [:]) {
        self.holder = holder
        self.module = module
        self.version = version
        self.props = props
    }
}

public struct RegistryRecord: Equatable, Sendable {
    public var schema: String?
    public var format: Int
    public var registry: String
    public var updatedAt: String
    public var routes: [RegistryRoute]
    public var holders: [RegistryHolder]

    public init(registry: String, updatedAt: String, routes: [RegistryRoute], holders: [RegistryHolder], schema: String? = nil) {
        self.schema = schema
        self.format = registryFormat
        self.registry = registry
        self.updatedAt = updatedAt
        self.routes = routes
        self.holders = holders
    }

    public init(json: JSONValue) throws {
        let checked = validateRegistry(json)
        guard checked.ok, case .object(let o) = json, case .string(let registry)? = o["registry"],
              case .string(let updatedAt)? = o["updatedAt"], case .array(let routes)? = o["routes"],
              case .array(let holders)? = o["holders"]
        else {
            throw VersimoError(.invalidRecord, "Invalid registry: \(checked.errors.joined(separator: "; "))")
        }
        var schema: String?
        if case .string(let s)? = o["$schema"] { schema = s }
        self.init(
            registry: registry,
            updatedAt: updatedAt,
            routes: routes.compactMap { r in
                guard case .object(let r) = r, case .string(let path)? = r["path"], case .string(let holder)? = r["holder"] else { return nil }
                return RegistryRoute(path: path, holder: holder)
            },
            holders: holders.compactMap { h in
                guard case .object(let h) = h, case .string(let holder)? = h["holder"], case .string(let module)? = h["module"] else { return nil }
                var version: String?
                if case .string(let v)? = h["version"] { version = v }
                var props: [String: JSONValue] = [:]
                if case .object(let p)? = h["props"] { props = p }
                return RegistryHolder(holder: holder, module: module, version: version, props: props)
            },
            schema: schema
        )
    }

    public init(data: Data) throws {
        let value: JSONValue
        do {
            value = try JSONDecoder().decode(JSONValue.self, from: data)
        } catch {
            throw VersimoError(.invalidRecord, "Invalid JSON for the registry: \(error.localizedDescription)")
        }
        try self.init(json: value)
    }
}

public enum FilledReason: String, Sendable {
    case rollout = "ROLLOUT"
    case `default` = "DEFAULT"
    case noUser = "NO_USER"
    case unhealthy = "UNHEALTHY"
    case pinned = "PINNED"
    case fallback = "FALLBACK"
    case noRecord = "NO_RECORD"
    case notInApp = "NOT_IN_APP"
}

public struct FilledHolder: Equatable, Sendable {
    public let holder: String
    public let module: String
    public let version: String?
    public let channel: Channel?
    public let reason: FilledReason
    public let props: [String: JSONValue]
}

public struct RouteMatch: Equatable, Sendable {
    public let holder: String
    public let params: [String: String]
}

private func matches(_ regex: NSRegularExpression, _ v: JSONValue?) -> Bool {
    if case .string(let s)? = v { return fullMatch(regex, s) != nil }
    return false
}

private func segments(_ path: String) -> [String] {
    path == "/"
        ? []
        : path.unicodeScalars.dropFirst().split(separator: "/", omittingEmptySubsequences: false).map { String(Substring($0)) }
}

private func scalarsEqual(_ a: String, _ b: String) -> Bool {
    a.unicodeScalars.elementsEqual(b.unicodeScalars)
}

private func pathError(_ value: JSONValue?) -> String? {
    guard case .string(let path)? = value, path.unicodeScalars.first == "/" else { return "must start with /" }
    if path == "/" { return nil }
    let parts = segments(path)
    var names = Set<String>()
    for (i, s) in parts.enumerated() {
        if s == "*" {
            if i != parts.count - 1 { return "may use * only as the last segment" }
        } else if fullMatch(paramSegment, s) != nil {
            if names.contains(s) { return "names \(s) twice" }
            names.insert(s)
        } else if fullMatch(literalSegment, s) == nil {
            return "has a bad segment \"\(s)\""
        }
    }
    return nil
}

private func shape(_ path: String) -> String {
    segments(path).map { $0.hasPrefix(":") ? ":" : $0 }.joined(separator: "/")
}

public func validateRegistry(_ value: JSONValue) -> ValidationResult {
    guard case .object(let rec) = value else {
        return ValidationResult(ok: false, errors: ["registry must be an object"])
    }
    var errors: [String] = []
    for key in rec.keys.sorted() where !registryKeys.contains(key) { errors.append("\(key) is not allowed") }
    if let s = rec["$schema"] {
        if case .string = s {} else { errors.append("$schema must be a string") }
    }
    if rec["format"] != .number(Double(registryFormat)) { errors.append("format must be \(registryFormat)") }
    if !matches(registrySlug, rec["registry"]) { errors.append("registry must be a lower-case slug such as \"shop-app\"") }
    if !isDateTime(rec["updatedAt"]) { errors.append("updatedAt must be an ISO 8601 date-time") }

    var holders = Set<String>()
    var holdersIsArray = false
    if case .array(let items)? = rec["holders"] {
        holdersIsArray = true
        for (i, item) in items.enumerated() {
            let at = "holders[\(i)]"
            guard case .object(let h) = item else {
                errors.append("\(at) must be an object")
                continue
            }
            for key in h.keys.sorted() where !holderKeys.contains(key) { errors.append("\(at).\(key) is not allowed") }
            if case .string(let name)? = h["holder"], fullMatch(registrySlug, name) != nil {
                if holders.contains(name) { errors.append("\(at).holder must be unique") } else { holders.insert(name) }
            } else {
                errors.append("\(at).holder must be a lower-case slug")
            }
            if !matches(registrySlug, h["module"]) { errors.append("\(at).module must be a lower-case slug") }
            if let v = h["version"] {
                if case .string(let s) = v, isSemver(s) {} else { errors.append("\(at).version must be a semver string") }
            }
            if let p = h["props"] {
                if case .object = p {} else { errors.append("\(at).props must be an object") }
            }
        }
    } else {
        errors.append("holders must be an array")
    }

    if case .array(let items)? = rec["routes"] {
        var shapes = Set<String>()
        for (i, item) in items.enumerated() {
            let at = "routes[\(i)]"
            guard case .object(let r) = item else {
                errors.append("\(at) must be an object")
                continue
            }
            for key in r.keys.sorted() where !routeKeys.contains(key) { errors.append("\(at).\(key) is not allowed") }
            if let bad = pathError(r["path"]) {
                errors.append("\(at).path \(bad)")
            } else if case .string(let path)? = r["path"] {
                let s = shape(path)
                if shapes.contains(s) { errors.append("\(at).path must be unique") }
                shapes.insert(s)
            }
            if case .string(let holder)? = r["holder"], fullMatch(registrySlug, holder) != nil {
                if holdersIsArray && !holders.contains(holder) { errors.append("\(at).holder must name one of holders") }
            } else {
                errors.append("\(at).holder must be a lower-case slug")
            }
        }
    } else {
        errors.append("routes must be an array")
    }
    return ValidationResult(ok: errors.isEmpty, errors: errors)
}

public func matchRoute(_ registry: RegistryRecord, path: String) -> RouteMatch? {
    var clean = path.unicodeScalars.prefix { $0 != "?" && $0 != "#" }
    if clean.count > 1 && clean.last == "/" { clean = clean.dropLast() }
    guard clean.first == "/" else { return nil }
    let parts = segments(String(Substring(clean)))
    routes: for route in registry.routes {
        let pattern = segments(route.path)
        var params: [String: String] = [:]
        for (i, p) in pattern.enumerated() {
            if p == "*" {
                params["*"] = parts.dropFirst(i).joined(separator: "/")
                return RouteMatch(holder: route.holder, params: params)
            }
            guard i < parts.count, !parts[i].isEmpty else { continue routes }
            if p.hasPrefix(":") {
                params[String(p.dropFirst())] = parts[i]
            } else if !scalarsEqual(p, parts[i]) {
                continue routes
            }
        }
        if parts.count == pattern.count { return RouteMatch(holder: route.holder, params: params) }
    }
    return nil
}

private func fill(
    _ h: RegistryHolder, _ record: ModuleRecord?, userId: String?, available: [String: [String]]?
) -> (String?, Channel?, FilledReason) {
    let shipped = available.map { $0[h.module] ?? [] }
    func inApp(_ v: String) -> Bool { shipped?.contains(v) ?? true }
    if let pinned = h.version {
        return inApp(pinned) ? (pinned, nil, .pinned) : (nil, nil, .notInApp)
    }
    guard let record else { return (nil, nil, .noRecord) }
    let r = resolve(record, userId: userId)
    if inApp(r.version) { return (r.version, r.channel, FilledReason(rawValue: r.reason.rawValue) ?? .default) }
    let fallbacks: [(Channel, String?)] = r.reason == .unhealthy
        ? [(.last, record.last)]
        : [(.current, record.current), (.last, record.last)]
    for (channel, version) in fallbacks {
        if let version, version != r.version, inApp(version) { return (version, channel, .fallback) }
    }
    return (nil, nil, .notInApp)
}

public func resolveRegistry(
    _ registry: RegistryRecord, modules: [ModuleRecord], userId: String? = nil, available: [String: [String]]? = nil
) -> [FilledHolder] {
    var byName: [String: ModuleRecord] = [:]
    for m in modules { byName[m.module] = m }
    return registry.holders.map { h in
        let (version, channel, reason) = fill(h, byName[h.module], userId: userId, available: available)
        return FilledHolder(holder: h.holder, module: h.module, version: version, channel: channel, reason: reason, props: h.props)
    }
}
