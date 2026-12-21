import Foundation

public let iosStoreSteps: [Int] = [1, 2, 5, 10, 20, 50, 100]
public let androidStoreSteps: [Int] = [1, 5, 20, 50, 100]
public let switchOnSteps: [Int] = [10, 50, 100]

/// A risk the release plan shows for one module.
public enum ReleaseWarning: String, Equatable, Sendable {
    case lastNotInAppAlready = "LAST_NOT_IN_APP_ALREADY"
    case lastNotInApp = "LAST_NOT_IN_APP"
    case lastNotInAppDuringSwitch = "LAST_NOT_IN_APP_DURING_SWITCH"
    case nextNotInApp = "NEXT_NOT_IN_APP"
}

/// One module and the version inside the store build.
public struct ReleaseModule: Equatable, Sendable {
    public var module: String
    public var version: String

    public init(module: String, version: String) {
        self.module = module
        self.version = version
    }
}

/// The native release to plan.
public struct ReleaseInput: Sendable {
    public var release: String
    public var platform: String
    public var modules: [ReleaseModule]
    public var records: [ModuleRecord]
    public var storeSteps: [Int]?
    public var switchAfter: Int?
    public var switchSteps: [Int]?

    public init(
        release: String, platform: String, modules: [ReleaseModule], records: [ModuleRecord],
        storeSteps: [Int]? = nil, switchAfter: Int? = nil, switchSteps: [Int]? = nil
    ) {
        self.release = release
        self.platform = platform
        self.modules = modules
        self.records = records
        self.storeSteps = storeSteps
        self.switchAfter = switchAfter
        self.switchSteps = switchSteps
    }
}

/// The module state once the dry run switches on the release.
public struct ReleaseAfter: Equatable, Sendable {
    public var last: String?
    public var current: String
    public var next: String?
    public var rollout: Int
}

/// Where a rollback sends users after the switch, and whether this app ships it.
public struct ReleaseRollback: Equatable, Sendable {
    public var to: String
    public var inApp: Bool
}

/// The dry run of one module in the release.
public struct ReleaseModulePlan: Equatable, Sendable {
    public var module: String
    public var from: String
    public var to: String
    public var changed: Bool
    public var ship: [String]
    public var keepLast: String?
    public var dropLast: String?
    public var after: ReleaseAfter
    public var rollback: ReleaseRollback?
    public var warnings: [ReleaseWarning]

    public var jsonValue: JSONValue {
        func optional(_ value: String?) -> JSONValue { value.map(JSONValue.string) ?? .null }
        return .object([
            "module": .string(module),
            "from": .string(from),
            "to": .string(to),
            "changed": .bool(changed),
            "ship": .array(ship.map(JSONValue.string)),
            "keepLast": optional(keepLast),
            "dropLast": optional(dropLast),
            "after": .object([
                "last": optional(after.last),
                "current": .string(after.current),
                "next": optional(after.next),
                "rollout": .number(Double(after.rollout)),
            ]),
            "rollback": rollback.map { .object(["to": .string($0.to), "inApp": .bool($0.inApp)]) } ?? .null,
            "warnings": .array(warnings.map { .string($0.rawValue) }),
        ])
    }
}

/// One phased store step, numbered from 1.
public struct ReleaseStep: Equatable, Sendable {
    public var step: Int
    public var percent: Int
}

/// The phased store rollout.
public struct ReleaseStore: Equatable, Sendable {
    public var steps: [ReleaseStep]
}

/// The share of the store release needed before Versimo switches on.
public struct ReleaseSwitchAfter: Equatable, Sendable {
    public var store: Int
}

/// The Versimo rollout once the store guard is met.
public struct ReleaseSwitchOn: Equatable, Sendable {
    public var after: ReleaseSwitchAfter
    public var steps: [Int]
}

/// The dry run of a native release. The input records are not changed.
public struct ReleasePlan: Equatable, Sendable {
    public var release: String
    public var platform: String
    public var overTheAir: Bool
    public var store: ReleaseStore
    public var switchOn: ReleaseSwitchOn
    public var modules: [ReleaseModulePlan]
    public var records: [ModuleRecord]

    public var jsonValue: JSONValue {
        .object([
            "release": .string(release),
            "platform": .string(platform),
            "overTheAir": .bool(overTheAir),
            "store": .object([
                "steps": .array(store.steps.map {
                    .object(["step": .number(Double($0.step)), "percent": .number(Double($0.percent))])
                }),
            ]),
            "switchOn": .object([
                "after": .object(["store": .number(Double(switchOn.after.store))]),
                "steps": .array(switchOn.steps.map { .number(Double($0)) }),
            ]),
            "modules": .array(modules.map { $0.jsonValue }),
            "records": .array(records.map { $0.jsonValue }),
        ])
    }
}

private func invalidInput(_ message: String) -> VersimoError {
    VersimoError(.invalidInput, message)
}

private func checkReleaseSteps(_ name: String, _ value: [Int], minimum: Int) throws -> [Int] {
    let ok = !value.isEmpty && value.enumerated().allSatisfy { index, n in
        n >= minimum && n <= 100 && (index == 0 || n > value[index - 1])
    }
    guard ok else { throw invalidInput("\(name) must be rising whole numbers from \(minimum) to 100") }
    guard value.last == 100 else { throw invalidInput("\(name) must end at 100") }
    return value
}

/// Dry runs a native release: the phased store release, then the switch on by Versimo.
public func planRelease(_ input: ReleaseInput, options: TransitionOptions = TransitionOptions()) throws -> ReleasePlan {
    guard !input.release.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        throw invalidInput("release must be the app version")
    }
    guard input.platform == "ios" || input.platform == "android" else {
        throw invalidInput("platform must be ios or android")
    }
    guard !input.modules.isEmpty else {
        throw invalidInput("modules must name at least one module")
    }
    var seenRecords = Set<String>()
    for (index, record) in input.records.enumerated() {
        let checked = validateRecord(record.jsonValue)
        guard checked.ok else {
            throw VersimoError(.invalidRecord, "records[\(index)]: \(checked.errors.joined(separator: "; "))")
        }
        guard seenRecords.insert(record.module).inserted else {
            throw invalidInput("records name \(record.module) twice")
        }
    }
    let storeSteps = try checkReleaseSteps(
        "storeSteps",
        input.storeSteps ?? (input.platform == "ios" ? iosStoreSteps : androidStoreSteps),
        minimum: 1
    )
    let switchSteps = try checkReleaseSteps("switchSteps", input.switchSteps ?? switchOnSteps, minimum: 1)
    let switchAfter = input.switchAfter ?? 100
    guard (1...100).contains(switchAfter) else {
        throw invalidInput("switchAfter must be a whole number from 1 to 100")
    }

    var seenNamed = Set<String>()
    var byModule: [String: ModuleRecord] = [:]
    var recordIndex: [String: Int] = [:]
    for (index, record) in input.records.enumerated() {
        byModule[record.module] = record
        recordIndex[record.module] = index
    }
    var records = input.records
    var modules: [ReleaseModulePlan] = []

    for entry in input.modules {
        let module = entry.module
        let version = entry.version
        guard seenNamed.insert(module).inserted else {
            throw invalidInput("\(module) is named twice")
        }
        guard let record = byModule[module] else {
            throw VersimoError(.notFound, "No record for module \(module)")
        }
        guard isSemver(version) else {
            throw invalidInput("Invalid semver for \(module): \(version)")
        }
        let changed = version != record.current
        if changed {
            guard try compareSemver(version, record.current) >= 0 else {
                throw invalidInput("\(module) \(version) must be greater than current \(record.current)")
            }
        }
        var after = record
        if changed {
            after = try draftNext(after, version: version, options: options)
            for step in switchSteps {
                after = try setRollout(after, to: step, options: options)
            }
            after = try promote(after, options: options)
            records[recordIndex[module]!] = after
        }
        var warnings: [ReleaseWarning] = []
        if record.last != nil {
            warnings.append(!record.healthy ? .lastNotInAppAlready : changed ? .lastNotInAppDuringSwitch : .lastNotInApp)
        }
        if !changed && record.next != nil { warnings.append(.nextNotInApp) }
        modules.append(ReleaseModulePlan(
            module: module,
            from: record.current,
            to: version,
            changed: changed,
            ship: changed ? [version, record.current] : [record.current],
            keepLast: changed ? record.current : nil,
            dropLast: changed ? nil : record.last,
            after: ReleaseAfter(last: after.last, current: after.current, next: after.next, rollout: after.rollout),
            rollback: after.last.map { ReleaseRollback(to: $0, inApp: changed) },
            warnings: warnings
        ))
    }

    return ReleasePlan(
        release: input.release,
        platform: input.platform,
        overTheAir: false,
        store: ReleaseStore(steps: storeSteps.enumerated().map {
            ReleaseStep(step: $0.offset + 1, percent: $0.element)
        }),
        switchOn: ReleaseSwitchOn(after: ReleaseSwitchAfter(store: switchAfter), steps: switchSteps),
        modules: modules,
        records: records
    )
}
