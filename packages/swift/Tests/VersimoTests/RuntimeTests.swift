import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import XCTest
import Versimo

private extension JSONValue {
    subscript(key: String) -> JSONValue? {
        if case .object(let o) = self { return o[key] }
        return nil
    }
    var items: [JSONValue] {
        if case .array(let a) = self { return a }
        return []
    }
    var text: String? {
        if case .string(let s) = self { return s }
        return nil
    }
    var number: Double? {
        if case .number(let d) = self { return d }
        return nil
    }
    var data: Data { (try? JSONEncoder().encode(self)) ?? Data() }
}

private func vectors() throws -> JSONValue {
    let bundle = Bundle.module
    let url = bundle.url(forResource: "vectors", withExtension: "json", subdirectory: "Resources")
        ?? bundle.url(forResource: "vectors", withExtension: "json")
    return try JSONDecoder().decode(JSONValue.self, from: Data(contentsOf: try XCTUnwrap(url)))
}

private final class Box<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: T
    init(_ value: T) { stored = value }
    var value: T {
        get { lock.lock(); defer { lock.unlock() }; return stored }
        set { lock.lock(); stored = newValue; lock.unlock() }
    }
}

private final class MemoryStorage: RuntimeStorage, @unchecked Sendable {
    let saved: Box<Data?>
    init(_ data: Data? = nil) { saved = Box(data) }
    func read() -> Data? { saved.value }
    func write(_ data: Data) throws { saved.value = data }
}

private func runtimeFile(_ current: String, revision: Int = 1000) -> Data {
    let module: JSONValue = .object([
        "module": .string("billing"), "last": .null, "current": .string(current), "next": .null,
        "rollout": .number(0), "healthy": .bool(true), "updatedAt": .string("2026-03-12T09:30:00Z"),
    ])
    return JSONValue.object([
        "format": .number(1), "app": .string("shop"), "revision": .number(Double(revision)),
        "updatedAt": .string("2026-03-12T09:30:00.000Z"), "signature": .null, "modules": .array([module]),
    ]).data
}

private func ms(_ date: Date) -> Double { (date.timeIntervalSince1970 * 1000).rounded() }

final class RuntimeTests: XCTestCase {
    func testRuntimeValidationVectors() throws {
        for c in try XCTUnwrap(vectors()["runtimeValidation"]).items {
            let r = validateRuntimeFile(c["file"] ?? .null)
            let words = r.errors.map { String($0.split(separator: " ", maxSplits: 1)[0]) }
            XCTAssertEqual(r.ok, c["ok"] == .bool(true), c["name"]?.text ?? "")
            XCTAssertEqual(words, c["errors"]?.items.compactMap(\.text), c["name"]?.text ?? "")
        }
    }

    func testRuntimeBuildVectors() throws {
        for c in try XCTUnwrap(vectors()["runtimeBuild"]).items {
            let modules = try (c["modules"]?.items ?? []).map { try ModuleRecord(json: $0) }
            let file = buildRuntimeFile(app: try XCTUnwrap(c["app"]?.text), modules: modules)
            XCTAssertEqual(file.jsonValue, c["expected"], c["name"]?.text ?? "")
        }
    }

    func testRuntimeScenarioVectors() async throws {
        let cases = try XCTUnwrap(vectors()["runtime"]).items
        XCTAssertGreaterThanOrEqual(cases.count, 8)
        for c in cases {
            let name = c["name"]?.text ?? ""
            let clock = Box(Date(timeIntervalSince1970: 0))
            let sent = Box<[JSONValue]>([])
            let responses = c["responses"]?.items ?? []
            let store = MemoryStorage(c["saved"]?.text.map { Data($0.utf8) })
            var options = RuntimeOptions()
            options.source = { etag in
                sent.value.append(etag.map(JSONValue.string) ?? .null)
                let r = responses[min(sent.value.count, responses.count) - 1]
                switch r["status"]?.text {
                case "error": throw URLError(.notConnectedToInternet)
                case "unchanged": return .unchanged
                default: return .changed(r["file"]?.data ?? Data(), etag: r["etag"]?.text)
                }
            }
            options.storage = store
            if let d = c["defaults"], d != .null { options.defaults = d.data }
            options.refresh = (c["refreshMs"]?.number ?? 0) / 1000
            options.jitter = (c["jitterMs"]?.number ?? 0) / 1000
            let random = c["random"]?.number ?? 0
            options.random = { random }
            options.now = { clock.value }
            options.inline = true
            let rt = VersimoRuntime(options)
            for step in c["steps"]?.items ?? [] {
                clock.value = Date(timeIntervalSince1970: (step["at"]?.number ?? 0) / 1000)
                let version = await rt.version(step["module"]?.text ?? "", userId: step["userId"]?.text)
                await rt.refresh()
                let st = await rt.state
                var savedEtag: JSONValue = .null
                if let raw = store.saved.value, let saved = try? JSONDecoder().decode(JSONValue.self, from: raw) {
                    savedEtag = saved["etag"] ?? .null
                }
                let got: JSONValue = .object([
                    "version": version.map(JSONValue.string) ?? .null,
                    "origin": .string(st.origin),
                    "revision": st.revision.map { .number(Double($0)) } ?? .null,
                    "etag": st.etag.map(JSONValue.string) ?? .null,
                    "fetches": .number(Double(st.fetches)),
                    "nextRefreshAt": .number(ms(st.nextRefreshAt)),
                    "sent": .array(sent.value),
                    "savedEtag": savedEtag,
                ])
                XCTAssertEqual(got, step["expected"], "\(name) at \(step["at"]?.number ?? 0)")
            }
        }
    }

    func testOriginRequestsStayUnderOneInAThousand() async {
        let clock = Box(Date(timeIntervalSince1970: 0))
        let calls = Box(0)
        let body = runtimeFile("1.0.0")
        var options = RuntimeOptions()
        options.source = { etag in
            calls.value += 1
            return etag == nil ? .changed(body, etag: "\"a\"") : .unchanged
        }
        options.noStorage = true
        options.now = { clock.value }
        options.inline = true
        let rt = VersimoRuntime(options)
        _ = await rt.version("billing", userId: "warm")
        let before = calls.value
        let evaluations = 100_000
        for i in 0..<evaluations {
            clock.value = Date(timeIntervalSince1970: Double(i) / 100)
            _ = await rt.version("billing", userId: "user-\(i)")
        }
        XCTAssertLessThan(Double(calls.value - before) / Double(evaluations), 0.001)
    }

    func testHungSourceFallsBackToDefaults() async {
        let cancelled = Box(0)
        var options = RuntimeOptions(defaults: runtimeFile("0.9.0"))
        options.source = { _ in
            do {
                try await Task.sleep(nanoseconds: 2_000_000_000)
            } catch {
                cancelled.value += 1
                throw error
            }
            return .unchanged
        }
        options.noStorage = true
        options.timeout = 0.05
        let rt = VersimoRuntime(options)
        let started = Date()
        let version = await rt.version("billing")
        XCTAssertEqual(version, "0.9.0")
        await rt.refresh(force: true)
        XCTAssertLessThan(Date().timeIntervalSince(started), 1)
        let st = await rt.state
        XCTAssertEqual(st.origin, "defaults")
        XCTAssertEqual(st.fetches, 2)
        try? await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertEqual(cancelled.value, 2)
    }

    func testCallersDuringTheFirstLoadWaitForIt() async {
        let calls = Box(0)
        var options = RuntimeOptions(defaults: runtimeFile("0.9.0"))
        options.source = { _ in
            calls.value += 1
            try await Task.sleep(nanoseconds: 100_000_000)
            return .changed(runtimeFile("1.0.0"), etag: "\"a\"")
        }
        options.noStorage = true
        let rt = VersimoRuntime(options)
        let seen = await withTaskGroup(of: String?.self) { group -> [String?] in
            for _ in 0..<4 { group.addTask { await rt.version("billing") } }
            var out: [String?] = []
            for await v in group { out.append(v) }
            return out
        }
        XCTAssertEqual(seen, Array(repeating: "1.0.0", count: 4))
        XCTAssertEqual(calls.value, 1)
    }

    func testSavedCopyIsServedBeforeTheNetwork() async throws {
        let saved = JSONValue.object([
            "etag": .string("\"d\""),
            "body": try JSONDecoder().decode(JSONValue.self, from: runtimeFile("1.0.0")),
        ])
        var options = RuntimeOptions()
        options.source = { _ in .changed(runtimeFile("2.0.0", revision: 2000), etag: "\"n\"") }
        options.storage = MemoryStorage(saved.data)
        options.inline = true
        let rt = VersimoRuntime(options)
        await rt.ready()
        let st = await rt.state
        XCTAssertEqual(st.origin, "disk")
        XCTAssertEqual(st.fetches, 0)
        let version = await rt.version("billing")
        XCTAssertEqual(version, "1.0.0")
        let next = await rt.version("billing")
        XCTAssertEqual(next, "2.0.0")
    }

    func testHTTPSourceSendsTheETagAndEscapesTheKey() async throws {
        let seen = Box<[URLRequest]>([])
        let source = httpRuntimeSource(runtimeURL(key: "vrk_x/y", base: "https://example.test/")) { request in
            seen.value.append(request)
            return request.value(forHTTPHeaderField: "if-none-match") == nil
                ? (200, runtimeFile("1.0.0"), "\"a\"") : (304, Data(), nil)
        }
        guard case .changed(_, let etag) = try await source(nil) else { return XCTFail("expected a body") }
        XCTAssertEqual(etag, "\"a\"")
        guard case .unchanged = try await source("\"a\"") else { return XCTFail("expected 304") }
        XCTAssertEqual(seen.value.first?.url?.absoluteString, "https://example.test/api/runtime/vrk_x%2Fy.json")
        XCTAssertEqual(seen.value.last?.value(forHTTPHeaderField: "if-none-match"), "\"a\"")
    }

    func testFileStorageIsPrivateAndAtomic() throws {
        XCTAssertEqual(runtimeStorageName(url: runtimeURL(key: "rk_a")), "app-c5eb4b44")
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).appendingPathComponent("versimo")
        defer { try? FileManager.default.removeItem(at: folder.deletingLastPathComponent()) }
        let storage = FileStorage(path: folder.appendingPathComponent("rtc-app.json"))
        XCTAssertNil(storage.read())
        try storage.write(Data("one".utf8))
        try storage.write(Data("two".utf8))
        XCTAssertEqual(storage.read(), Data("two".utf8))
        let fm = FileManager.default
        XCTAssertEqual(try fm.contentsOfDirectory(atPath: folder.path), ["rtc-app.json"])
        XCTAssertEqual((try fm.attributesOfItem(atPath: storage.path.path)[.posixPermissions] as? NSNumber)?.intValue, 0o600)
        XCTAssertEqual((try fm.attributesOfItem(atPath: folder.path)[.posixPermissions] as? NSNumber)?.intValue, 0o700)
    }

    func testCoreNamesNoVendor() throws {
        let sources = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Sources/Versimo")
        let files = try FileManager.default.contentsOfDirectory(atPath: sources.path).filter { $0.hasSuffix(".swift") }
        XCTAssertGreaterThanOrEqual(files.count, 5)
        for f in files {
            let text = try String(contentsOf: sources.appendingPathComponent(f), encoding: .utf8).lowercased()
            for vendor in ["posthog", "datadog", "appconfig"] {
                XCTAssertFalse(text.contains(vendor), "\(f) names \(vendor)")
            }
        }
    }
}
