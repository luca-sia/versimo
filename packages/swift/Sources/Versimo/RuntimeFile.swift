import Foundation

public let runtimeFormat = 1

private let runtimeKeys: Set<String> = ["$schema", "format", "app", "revision", "updatedAt", "modules", "signature"]
private let maxSafeInteger = 9_007_199_254_740_991.0
private let stampRegex = try! NSRegularExpression(
    pattern: "^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(\\.[0-9]+)?(?:Z|([+-])([0-9]{2}):([0-9]{2}))\\z"
)

/// Every module of one app. Modules carry no history.
public struct RuntimeFile: Equatable, Sendable {
    public var schema: String?
    public var format: Int
    public var app: String
    public var revision: Int
    public var updatedAt: String
    public var modules: [ModuleRecord]
    public var signature: String?

    public init(
        app: String, revision: Int, updatedAt: String, modules: [ModuleRecord], signature: String? = nil, schema: String? = nil
    ) {
        self.schema = schema
        self.format = runtimeFormat
        self.app = app
        self.revision = revision
        self.updatedAt = updatedAt
        self.modules = modules
        self.signature = signature
    }

    /// Validates `json` and builds a runtime file. Throws `invalidRecord`.
    public init(json: JSONValue) throws {
        let checked = validateRuntimeFile(json)
        guard checked.ok, case .object(let o) = json, case .array(let items)? = o["modules"],
              case .number(let revision)? = o["revision"], case .string(let app)? = o["app"],
              case .string(let updatedAt)? = o["updatedAt"]
        else {
            throw VersimoError(.invalidRecord, "Invalid runtime file: \(checked.errors.joined(separator: "; "))")
        }
        var signature: String?
        if case .string(let s)? = o["signature"] { signature = s }
        var schema: String?
        if case .string(let s)? = o["$schema"] { schema = s }
        self.init(
            app: app, revision: Int(revision), updatedAt: updatedAt,
            modules: try items.map { try ModuleRecord(json: $0) }, signature: signature, schema: schema
        )
    }

    /// Reads and validates a runtime file from JSON data. Throws `invalidRecord`.
    public init(data: Data) throws {
        let value: JSONValue
        do {
            value = try JSONDecoder().decode(JSONValue.self, from: data)
        } catch {
            throw VersimoError(.invalidRecord, "Invalid JSON for the runtime file: \(error.localizedDescription)")
        }
        try self.init(json: value)
    }

    public var jsonValue: JSONValue {
        var o: [String: JSONValue] = [
            "format": .number(Double(format)),
            "app": .string(app),
            "revision": .number(Double(revision)),
            "updatedAt": .string(updatedAt),
            "modules": .array(modules.map { m in
                var plain = m
                plain.history = nil
                plain.schema = nil
                return plain.jsonValue
            }),
            "signature": signature.map(JSONValue.string) ?? .null,
        ]
        if let schema { o["$schema"] = .string(schema) }
        return .object(o)
    }
}

/// Checks a runtime file. It never throws. Each error names the field.
public func validateRuntimeFile(_ value: JSONValue) -> ValidationResult {
    guard case .object(let file) = value else {
        return ValidationResult(ok: false, errors: ["file must be an object"])
    }
    var errors: [String] = []
    for key in file.keys.sorted() where !runtimeKeys.contains(key) { errors.append("\(key) is not allowed") }
    if let s = file["$schema"], !isString(s) { errors.append("$schema must be a string") }
    if file["format"] != .number(Double(runtimeFormat)) { errors.append("format must be \(runtimeFormat)") }
    if case .string(let app)? = file["app"], (1...200).contains(app.utf16.count) {} else {
        errors.append("app must be a string of 1 to 200 characters")
    }
    if case .number(let r)? = file["revision"], r.isFinite, r == r.rounded(.towardZero), r >= 0, r <= maxSafeInteger {} else {
        errors.append("revision must be a whole number of 0 or more")
    }
    if !isDateTime(file["updatedAt"]) { errors.append("updatedAt must be an ISO 8601 date-time") }
    if let s = file["signature"], s != .null, !isString(s) { errors.append("signature must be a string or null") }
    guard case .array(let modules)? = file["modules"] else {
        errors.append("modules must be an array")
        return ValidationResult(ok: false, errors: errors)
    }
    var seen = Set<String>()
    for (i, m) in modules.enumerated() {
        var record = m
        if case .object(var o) = m {
            if o["history"] != nil { errors.append("modules[\(i)].history is not allowed") }
            if o["$schema"] != nil { errors.append("modules[\(i)].$schema is not allowed") }
            o["history"] = nil
            o["$schema"] = nil
            record = .object(o)
        }
        for e in validateRecord(record).errors { errors.append("modules[\(i)].\(e)") }
        if case .object(let o) = m, case .string(let name)? = o["module"] {
            if seen.contains(name) { errors.append("modules[\(i)].module must be unique") }
            seen.insert(name)
        }
    }
    return ValidationResult(ok: errors.isEmpty, errors: errors)
}

private func isString(_ v: JSONValue) -> Bool {
    if case .string = v { return true }
    return false
}

/// The runtime file for an app: modules without history, sorted by name, revision the newest change.
public func buildRuntimeFile(app: String, modules: [ModuleRecord]) -> RuntimeFile {
    let sorted = modules.map { m -> ModuleRecord in
        var plain = m
        plain.history = nil
        plain.schema = nil
        return plain
    }.sorted { Array($0.module.unicodeScalars.map(\.value)).lexicographicallyPrecedes($1.module.unicodeScalars.map(\.value)) }
    let newest = sorted.map { epochMillis($0.updatedAt) }.max() ?? 0
    return RuntimeFile(app: app, revision: max(newest, 0), updatedAt: isoStamp(max(newest, 0)), modules: sorted)
}

private func daysFromCivil(_ year: Int, _ month: Int, _ day: Int) -> Int {
    let y = month <= 2 ? year - 1 : year
    let era = (y >= 0 ? y : y - 399) / 400
    let yoe = y - era * 400
    let doy = (153 * ((month + 9) % 12) + 2) / 5 + day - 1
    return era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
}

private func civilFromDays(_ days: Int) -> (Int, Int, Int) {
    let z = days + 719_468
    let era = (z >= 0 ? z : z - 146_096) / 146_097
    let doe = z - era * 146_097
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100)
    let mp = (5 * doy + 2) / 153
    let day = doy - (153 * mp + 2) / 5 + 1
    let month = mp < 10 ? mp + 3 : mp - 9
    return (yoe + era * 400 + (month <= 2 ? 1 : 0), month, day)
}

/// A date-time in epoch milliseconds, read as JavaScript's Date.parse does, or 0.
func epochMillis(_ text: String) -> Int {
    guard let g = fullMatch(stampRegex, text) else { return 0 }
    func n(_ i: Int) -> Int { Int(g[i] ?? "") ?? 0 }
    let days = daysFromCivil(n(1), n(2), 1) + n(3) - 1
    var ms = ((days * 24 + n(4)) * 60 + n(5)) * 60_000 + n(6) * 1000
    if let fraction = g[7] { ms += Int(String((fraction.dropFirst() + "00").prefix(3))) ?? 0 }
    if let sign = g[8] {
        let offset = (n(9) * 60 + n(10)) * 60_000
        ms += sign == "+" ? -offset : offset
    }
    return ms
}

func isoStamp(_ ms: Int) -> String {
    let days = Int((Double(ms) / 86_400_000).rounded(.down))
    let rest = ms - days * 86_400_000
    let (y, m, d) = civilFromDays(days)
    return String(
        format: "%04d-%02d-%02dT%02d:%02d:%02d.%03dZ",
        y, m, d, rest / 3_600_000, rest / 60000 % 60, rest / 1000 % 60, rest % 1000
    )
}
