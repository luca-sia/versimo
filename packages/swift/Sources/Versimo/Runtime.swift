import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
#if canImport(Glibc)
import Glibc
#endif

/// What one fetch of the runtime file brought back.
public enum RuntimeFetch: Sendable {
    case unchanged
    case changed(Data, etag: String?)
}

/// Fetches the runtime file. `etag` is the one held, sent as `If-None-Match`.
public typealias RuntimeSource = @Sendable (_ etag: String?) async throws -> RuntimeFetch

/// Does one request and returns the status code, body and ETag header.
public typealias RuntimeFetcher = @Sendable (URLRequest) async throws -> (status: Int, body: Data, etag: String?)

/// Keeps the saved copy between runs.
public protocol RuntimeStorage: Sendable {
    func read() -> Data?
    func write(_ data: Data) throws
}

public struct RuntimeState: Equatable, Sendable {
    /// "disk", "network", "defaults" or "none".
    public var origin: String
    public var revision: Int?
    public var etag: String?
    public var nextRefreshAt: Date
    public var fetches: Int
}

public struct RuntimeOptions: Sendable {
    /// A custom source. Without one, `url` or `key` picks the runtime file to fetch.
    public var source: RuntimeSource?
    public var url: String?
    public var key: String?
    public var base: String = "https://versimo.dev"
    public var fetch: RuntimeFetcher?
    /// The saved copy. Nil keeps it in the user cache folder unless `noStorage` is set.
    public var storage: RuntimeStorage?
    public var noStorage = false
    /// Names the saved copy. Set it with a custom source.
    public var name: String?
    /// The bundled defaults, a runtime file as JSON.
    public var defaults: Data?
    /// Seconds between fetches.
    public var refresh: TimeInterval = 30
    /// Most seconds added at random to each interval. Nil is a tenth of `refresh`.
    public var jitter: TimeInterval?
    /// Seconds a fetch may take before it counts as failed.
    public var timeout: TimeInterval = 5
    public var now: @Sendable () -> Date = { Date() }
    public var random: @Sendable () -> Double = { Double.random(in: 0..<1) }
    /// Fetches on the caller instead of in a background task.
    public var inline = false

    public init(key: String? = nil, defaults: Data? = nil) {
        self.key = key
        self.defaults = defaults
    }
}

public func runtimeURL(key: String, base: String = "https://versimo.dev") -> String {
    var b = base
    while b.hasSuffix("/") { b.removeLast() }
    let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_.!~*'()"))
    return "\(b)/api/runtime/\(key.addingPercentEncoding(withAllowedCharacters: allowed) ?? key).json"
}

/// The saved copy name: `name`, else a FNV-1a hash of the runtime URL, else "default".
public func runtimeStorageName(name: String? = nil, url: String? = nil) -> String {
    if let name, !name.isEmpty { return name }
    guard let url, !url.isEmpty else { return "default" }
    var h: UInt32 = 0x811C_9DC5
    for unit in url.utf16 { h = (h ^ UInt32(unit)) &* 0x0100_0193 }
    return "app-" + String(format: "%08x", h)
}

public func httpRuntimeSource(_ url: String, timeout: TimeInterval = 10, fetch: RuntimeFetcher? = nil) -> RuntimeSource {
    let fetch = fetch ?? defaultRuntimeFetch
    return { etag in
        guard let u = URL(string: url) else { throw VersimoError(.sourceError, "Invalid URL: \(url)") }
        var request = URLRequest(url: u, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        request.setValue("application/json", forHTTPHeaderField: "accept")
        if let etag { request.setValue(etag, forHTTPHeaderField: "if-none-match") }
        let result = try await fetch(request)
        if result.status == 304 { return .unchanged }
        guard (200...299).contains(result.status) else {
            throw VersimoError(.sourceError, "Fetching \(url) returned \(result.status)")
        }
        return .changed(result.body, etag: result.etag)
    }
}

@Sendable private func defaultRuntimeFetch(_ request: URLRequest) async throws -> (status: Int, body: Data, etag: String?) {
    let (data, response) = try await URLSession.shared.data(for: request)
    guard let http = response as? HTTPURLResponse else { throw VersimoError(.sourceError, "Not an HTTP response") }
    return (http.statusCode, data, http.value(forHTTPHeaderField: "etag"))
}

public func runtimeCacheFolder() -> URL {
    if let xdg = ProcessInfo.processInfo.environment["XDG_CACHE_HOME"], !xdg.isEmpty {
        return URL(fileURLWithPath: xdg).appendingPathComponent("versimo")
    }
    let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
        ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent(".cache")
    return caches.appendingPathComponent("versimo")
}

/// A saved copy in one private file, written to a temporary file and renamed into place.
public struct FileStorage: RuntimeStorage {
    public let path: URL

    public init(path: URL? = nil, name: String = "default") {
        self.path = path ?? runtimeCacheFolder().appendingPathComponent("rtc-\(name).json")
    }

    public func read() -> Data? {
        try? Data(contentsOf: path)
    }

    public func write(_ data: Data) throws {
        let folder = path.deletingLastPathComponent()
        try FileManager.default.createDirectory(
            at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700]
        )
        let tmp = folder.appendingPathComponent(".rtc-\(UUID().uuidString).tmp")
        guard FileManager.default.createFile(atPath: tmp.path, contents: data, attributes: [.posixPermissions: 0o600]) else {
            throw VersimoError(.sourceError, "Could not write \(tmp.path)")
        }
        if rename(tmp.path, path.path) != 0 {
            try? FileManager.default.removeItem(at: tmp)
            throw VersimoError(.sourceError, "Could not rename to \(path.path)")
        }
    }
}

private final class Once<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<T, Never>?
    private var tasks: [Task<Void, Never>] = []

    init(_ continuation: CheckedContinuation<T, Never>) {
        self.continuation = continuation
    }

    /// Keeps tasks to cancel on the first resume, or cancels them at once after it.
    func hold(_ more: Task<Void, Never>...) {
        lock.lock()
        let done = continuation == nil
        if !done { tasks += more }
        lock.unlock()
        if done { more.forEach { $0.cancel() } }
    }

    func resume(_ value: T) {
        lock.lock()
        let c = continuation
        continuation = nil
        let held = tasks
        tasks = []
        lock.unlock()
        held.forEach { $0.cancel() }
        c?.resume(returning: value)
    }
}

private func parseRuntime(_ data: Data?) -> RuntimeFile? {
    guard let data, let json = try? JSONDecoder().decode(JSONValue.self, from: data) else { return nil }
    return try? RuntimeFile(json: json)
}

/// Serves module records from one runtime file in memory. Evaluations never throw.
/// The order is memory, the saved copy, the network, then the bundled defaults.
public actor VersimoRuntime {
    private let source: RuntimeSource?
    private let storage: RuntimeStorage?
    private let defaults: RuntimeFile?
    private let refreshInterval: TimeInterval
    private let jitter: TimeInterval
    private let timeout: TimeInterval
    private let now: @Sendable () -> Date
    private let random: @Sendable () -> Double
    private let inline: Bool

    private var modules: [String: ModuleRecord] = [:]
    private var file: RuntimeFile?
    private var etag: String?
    private var origin = "none"
    private var nextRefreshAt = Date(timeIntervalSince1970: 0)
    private var dueNow = false
    private var fetches = 0
    private var started = false
    private var starting: Task<Void, Never>?
    private var inflight: Task<Void, Never>?

    public init(_ options: RuntimeOptions) {
        let url = options.url ?? options.key.map { runtimeURL(key: $0, base: options.base) }
        source = options.source ?? url.map { httpRuntimeSource($0, timeout: options.timeout, fetch: options.fetch) }
        if options.noStorage {
            storage = nil
        } else {
            storage = options.storage ?? FileStorage(name: runtimeStorageName(name: options.name, url: url))
        }
        defaults = parseRuntime(options.defaults)
        refreshInterval = options.refresh
        jitter = options.jitter ?? options.refresh / 10
        timeout = options.timeout
        now = options.now
        random = options.random
        inline = options.inline
    }

    private func use(_ f: RuntimeFile, _ from: String, _ tag: String?) {
        file = f
        etag = tag
        origin = from
        modules = Dictionary(f.modules.map { ($0.module, $0) }, uniquingKeysWith: { a, _ in a })
    }

    private func call(_ tag: String?) async -> RuntimeFetch? {
        guard let source else { return nil }
        let timeout = self.timeout
        return await withCheckedContinuation { (c: CheckedContinuation<RuntimeFetch?, Never>) in
            let once = Once(c)
            let work = Task { once.resume(try? await source(tag)) }
            let timer = Task {
                try? await Task.sleep(nanoseconds: UInt64(max(timeout, 0) * 1_000_000_000))
                once.resume(nil)
            }
            once.hold(work, timer)
        }
    }

    private func fetchOnce() async {
        guard source != nil else { return }
        fetches += 1
        let result = await call(etag)
        let jitterMs = (random() * (jitter * 1000 + 1)).rounded(.down)
        nextRefreshAt = now().addingTimeInterval(refreshInterval + jitterMs / 1000)
        switch result {
        case nil:
            return
        case .unchanged?:
            if file != nil && origin != "defaults" { origin = "network" }
        case .changed(let body, let tag)?:
            guard let incoming = parseRuntime(body) else { return }
            if let file, origin == "network", incoming.revision < file.revision { return }
            use(incoming, "network", tag)
            guard let storage, let json = try? JSONDecoder().decode(JSONValue.self, from: body) else { return }
            let saved = JSONValue.object(["etag": tag.map(JSONValue.string) ?? .null, "body": json])
            if let data = try? JSONEncoder().encode(saved) { try? storage.write(data) }
        }
    }

    private func start() -> Task<Void, Never> {
        dueNow = false
        let task = Task { await self.fetchOnce(); self.finish() }
        inflight = task
        return task
    }

    private func finish() {
        inflight = nil
    }

    private var due: Bool { dueNow || now() >= nextRefreshAt }

    /// Fetches now when a fetch is due, or always with force, and waits for it.
    /// When a fetch is already running it waits for that one.
    public func refresh(force: Bool = false) async {
        if let inflight {
            await inflight.value
            return
        }
        guard source != nil, force || due else { return }
        await start().value
    }

    private func kick() async {
        guard source != nil, inflight == nil, due else { return }
        let task = start()
        if inline { await task.value }
    }

    /// Loads the saved copy, or waits for the first fetch when there is none,
    /// then falls back to the defaults. Callers during the first load wait for it.
    public func ready() async {
        if started { return }
        if let starting {
            await starting.value
            return
        }
        let task = Task { await self.load() }
        starting = task
        await task.value
        started = true
    }

    private func load() async {
        if let raw = storage?.read(),
           let saved = try? JSONDecoder().decode(JSONValue.self, from: raw),
           case .object(let o) = saved, let body = o["body"], let f = try? RuntimeFile(json: body) {
            var tag: String?
            if case .string(let s)? = o["etag"] { tag = s }
            use(f, "disk", tag)
            dueNow = true
            return
        }
        await refresh(force: true)
        if file == nil, let defaults { use(defaults, "defaults", nil) }
    }

    /// The record of a module from memory, or nil when there is none.
    public func record(_ module: String) async -> ModuleRecord? {
        await ready()
        let m = modules[module]
        await kick()
        return m
    }

    /// The version this user gets, with the reason, or nil when the module is unknown.
    public func resolve(_ module: String, userId: String? = nil) async -> Resolution? {
        guard let r = await record(module) else { return nil }
        return Versimo.resolve(r, userId: userId)
    }

    /// The version this user gets, or nil when the module is unknown.
    public func version(_ module: String, userId: String? = nil) async -> String? {
        await resolve(module, userId: userId)?.version
    }

    public var state: RuntimeState {
        RuntimeState(origin: origin, revision: file?.revision, etag: etag, nextRefreshAt: nextRefreshAt, fetches: fetches)
    }
}
