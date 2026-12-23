import Foundation
import SwiftUI
import UIKit
import WebKit

/// Settings baked into a build. A normal build has none. The self-check build used for testing
/// carries a pairing link and drives the interface itself, sending what it sees to the PC.
struct BuildConfig: Decodable {
    var link: String?
    var selfcheck: Bool?

    static func load() -> BuildConfig {
        guard let url = Bundle.module.url(forResource: "Pairing", withExtension: "json"),
              let data = try? Data(contentsOf: url),
              let c = try? JSONDecoder().decode(BuildConfig.self, from: data) else { return BuildConfig() }
        return c
    }
}

@MainActor
@Observable
final class AppModel {
    static let shared = AppModel()

    enum Screen { case pair, connecting, web, offline }

    var screen: Screen = .connecting
    var pairing: Pairing?
    var host: String?
    var message: String?
    var status: String?
    var busy = false
    var scanning = false
    var connected = true
    /// Bumped to load the interface again from scratch (a new address, or after pairing).
    var reloadToken = 0

    @ObservationIgnored weak var web: WKWebView?
    @ObservationIgnored let config = BuildConfig.load()
    @ObservationIgnored private var pendingSession: String?
    @ObservationIgnored private var retry: Task<Void, Never>?
    @ObservationIgnored private var recheck: Task<Void, Never>?
    @ObservationIgnored private var background: UIBackgroundTaskIdentifier = .invalid
    @ObservationIgnored private var started = false

    var selfcheck: Bool { config.selfcheck == true && pairing?.test == true }

    init() {
        pairing = Keychain.load()
        // A normal build never keeps a pairing a test build made.
        if config.link == nil, pairing?.test == true {
            Keychain.delete()
            pairing = nil
        }
    }

    func start() {
        guard !started else { return }
        started = true
        if let text = config.link, let link = PairLink(text), pairing?.test != true || pairing?.fingerprint != link.fingerprint {
            screen = .pair
            Task { await pair(link, test: true) }
            return
        }
        if pairing != nil { connect() } else { screen = .pair }
    }

    // MARK: Pairing

    func handle(_ url: URL) {
        guard let link = PairLink(url.absoluteString) else { return }
        scanning = false
        if screen != .pair { screen = .pair }
        Task { await pair(link) }
    }

    func pair(text: String) {
        guard let link = PairLink(text) else {
            message = "That isn't a Kuro Code pairing link. On your PC: Settings › Phone › Pair a phone › Copy pairing link."
            return
        }
        Task { await pair(link) }
    }

    func pair(_ link: PairLink, test: Bool = false) async {
        guard !busy else { return }
        busy = true
        scanning = false
        message = nil
        defer {
            busy = false
            status = nil
        }
        let api = PCClient(fingerprint: link.fingerprint, port: link.port)
        status = "Looking for \(link.name)…"
        var found: String?
        // The first time, iPhone asks whether Kuro Code may use the local network; keep trying while it does.
        for attempt in 0..<8 {
            found = await api.reachable(link.hosts)
            if found != nil { break }
            if attempt == 0 { status = "Looking for \(link.name)… If your iPhone asks to find devices on your local network, tap Allow." }
            try? await Task.sleep(nanoseconds: 2_500_000_000)
        }
        guard let host = found else {
            message = "Couldn't reach \(link.name). Check that this phone is on the same Wi‑Fi as the PC (or both are on Tailscale), that phone access is on in Kuro Code, and that Windows Firewall lets Kuro Code use private networks."
            return
        }
        status = "Pairing with \(link.name)…"
        do {
            let r = try await api.pair(host: host, code: link.code, name: UIDevice.current.name, model: UIDevice.current.model)
            let p = Pairing(hosts: link.hosts, port: link.port, fingerprint: link.fingerprint, token: r.token, deviceId: r.deviceId,
                            pcName: r.pcName ?? link.name, lastHost: host, test: test ? true : nil)
            Keychain.save(p)
            pairing = p
            self.host = host
            Notifier.lastSeen = Date().timeIntervalSince1970 * 1000
            reloadToken += 1
            screen = .web
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            _ = await Notifier.shared.requestPermission()
        } catch {
            message = (error as? PCError)?.message ?? error.localizedDescription
        }
    }

    func unpair(_ why: String? = nil) {
        retry?.cancel()
        Keychain.delete()
        pairing = nil
        host = nil
        screen = .pair
        message = why
    }

    // MARK: Connection

    func connect() {
        guard let p = pairing else {
            screen = .pair
            return
        }
        if screen != .web { screen = .connecting }
        retry?.cancel()
        retry = Task {
            let api = PCClient(p)
            while !Task.isCancelled {
                if let h = await api.reachable(p.hosts, prefer: p.lastHost) {
                    use(h)
                    return
                }
                if screen != .web { screen = .offline }
                try? await Task.sleep(nanoseconds: 4_000_000_000)
            }
        }
    }

    private func use(_ h: String) {
        if var p = pairing, p.lastHost != h {
            p.lastHost = h
            Keychain.save(p)
            pairing = p
        }
        if host != h || screen != .web {
            host = h
            reloadToken += 1
        }
        screen = .web
    }

    /// The page couldn't load at all.
    func webFailed() {
        screen = .offline
        connect()
    }

    func phaseChanged(_ phase: ScenePhase) {
        switch phase {
        case .background:
            Refresher.schedule()
            // A little time to keep delivering notifications for work that is finishing.
            background = UIApplication.shared.beginBackgroundTask(withName: "k3-events") { [weak self] in
                Task { @MainActor in self?.endBackground() }
            }
        case .active:
            endBackground()
            if screen == .offline { connect() }
            web?.evaluateJavaScript("window.__k3Resume && window.__k3Resume()")
        default:
            break
        }
    }

    private func endBackground() {
        if background != .invalid {
            UIApplication.shared.endBackgroundTask(background)
            background = .invalid
        }
    }

    // MARK: From the page

    func openSession(_ id: String) {
        guard screen == .web, let web else {
            pendingSession = id
            return
        }
        web.evaluateJavaScript("window.dispatchEvent(new CustomEvent('k3:opensession', { detail: { id: \(js(id)) } }))")
    }

    func message(_ body: [String: Any]) {
        switch body["type"] as? String {
        case "ready":
            if let id = pendingSession {
                pendingSession = nil
                openSession(id)
            }
        case "connection":
            connected = body["connected"] as? Bool ?? true
            recheck?.cancel()
            if !connected { scheduleRecheck() }
        case "notify":
            guard let raw = body["note"], let data = try? JSONSerialization.data(withJSONObject: raw),
                  let note = try? JSONDecoder().decode(Note.self, from: data) else { return }
            // Open in front of you, the interface already shows it.
            if UIApplication.shared.applicationState != .active || selfcheck {
                Task {
                    let posted = await Notifier.shared.post(note)
                    if selfcheck { report("notify-\(note.kind)", data: ["posted": posted, "permission": await Notifier.shared.status(), "title": note.title ?? "", "text": note.text ?? ""]) }
                }
            } else {
                Notifier.lastSeen = note.at
            }
        case "unpaired":
            unpair("\(pairing?.pcName ?? "Your PC") removed this phone. Pair again to keep using it.")
        case "open":
            if let s = body["url"] as? String, let u = URL(string: s), ["http", "https", "mailto"].contains(u.scheme ?? "") {
                UIApplication.shared.open(u)
            }
        case "haptic":
            switch body["kind"] as? String {
            case "success": UINotificationFeedbackGenerator().notificationOccurred(.success)
            case "warning": UINotificationFeedbackGenerator().notificationOccurred(.warning)
            case "medium": UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            default: UIImpactFeedbackGenerator(style: .light).impactOccurred()
            }
        case "snapshot":
            if selfcheck, let label = body["label"] as? String { snapshot(label) }
        case "native":
            if selfcheck, let label = body["label"] as? String { reportNative(label) }
        default:
            break
        }
    }

    /// Lost the PC for a while: maybe it is reachable at another address now (Wi‑Fi ↔ Tailscale).
    private func scheduleRecheck() {
        recheck = Task {
            try? await Task.sleep(nanoseconds: 10_000_000_000)
            guard !Task.isCancelled, !connected, let p = pairing else { return }
            if let h = await PCClient(p).reachable(p.hosts, prefer: host), h != host { use(h) }
        }
    }

    // MARK: Self-check build

    private func report(_ label: String, png: Data? = nil, data: Any? = nil) {
        guard let p = pairing, let h = host else { return }
        Task { await PCClient(p).report(host: h, label: label, png: png, data: data) }
    }

    private func snapshot(_ label: String) {
        guard let web, let p = pairing, let h = host else { return }
        web.takeSnapshot(with: nil) { image, _ in
            Task { @MainActor in
                var png: Data?
                if let image {
                    let format = UIGraphicsImageRendererFormat()
                    format.scale = 2
                    png = UIGraphicsImageRenderer(size: image.size, format: format).pngData { _ in image.draw(at: .zero) }
                }
                await PCClient(p).report(host: h, label: label, png: png)
                _ = try? await web.evaluateJavaScript("window.__k3SnapDone && window.__k3SnapDone(\(js(label)))")
            }
        }
    }

    private func reportNative(_ label: String) {
        Task {
            var sys = utsname()
            uname(&sys)
            let machine = withUnsafePointer(to: &sys.machine) { $0.withMemoryRebound(to: CChar.self, capacity: 256) { String(cString: $0) } }
            let d = UIDevice.current
            let refresh: String
            switch UIApplication.shared.backgroundRefreshStatus {
            case .available: refresh = "available"
            case .denied: refresh = "denied"
            case .restricted: refresh = "restricted"
            @unknown default: refresh = "unknown"
            }
            let b = UIScreen.main.bounds
            report(label, data: [
                "system": "\(d.systemName) \(d.systemVersion)",
                "machine": machine,
                "notifications": await Notifier.shared.status(),
                "backgroundRefresh": refresh,
                "host": host ?? "",
                "pcName": pairing?.pcName ?? "",
                "screen": [b.width, b.height],
                "scale": UIScreen.main.scale,
                "app": Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "",
                "bundle": Bundle.main.bundleIdentifier ?? "",
            ])
        }
    }
}

/// A Swift string as a JavaScript string literal.
func js(_ s: String) -> String {
    let data = (try? JSONSerialization.data(withJSONObject: [s])) ?? Data("[\"\"]".utf8)
    let arr = String(decoding: data, as: UTF8.self)
    return String(arr.dropFirst().dropLast())
}
