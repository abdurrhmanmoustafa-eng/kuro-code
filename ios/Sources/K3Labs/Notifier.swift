import BackgroundTasks
import Foundation
import UIKit
import UserNotifications

/// Local notifications: the agent finished, stopped with an error, or is waiting on you.
final class Notifier: NSObject, UNUserNotificationCenterDelegate {
    static let shared = Notifier()
    private let center = UNUserNotificationCenter.current()
    /// Notes newer than this (ms since 1970, the PC's clock) haven't been shown yet.
    static var lastSeen: Double {
        get { UserDefaults.standard.double(forKey: "lastNoteAt") }
        set { if newValue > lastSeen { UserDefaults.standard.set(newValue, forKey: "lastNoteAt") } }
    }

    func setUp() {
        center.delegate = self
    }

    func requestPermission() async -> Bool {
        (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
    }

    func status() async -> String {
        switch await center.notificationSettings().authorizationStatus {
        case .authorized: return "authorized"
        case .denied: return "denied"
        case .notDetermined: return "notDetermined"
        case .provisional: return "provisional"
        case .ephemeral: return "ephemeral"
        @unknown default: return "unknown"
        }
    }

    @discardableResult
    func post(_ n: Note) async -> Bool {
        Notifier.lastSeen = n.at
        let c = UNMutableNotificationContent()
        let name = n.title?.isEmpty == false ? n.title! : "Kuro Code"
        switch n.kind {
        case "approval": c.title = "Waiting for your OK"
        case "question": c.title = "Kuro Code has a question"
        case "error": c.title = "Stopped with an error"
        default: c.title = "Done"
        }
        c.subtitle = name
        c.body = String((n.text ?? "").prefix(240))
        c.sound = .default
        c.threadIdentifier = n.sessionId ?? "k3"
        if let id = n.sessionId { c.userInfo = ["sessionId": id] }
        if n.kind == "approval" || n.kind == "question" { c.interruptionLevel = .timeSensitive }
        let id = "\(n.sessionId ?? "k3")-\(Int64(n.at))"
        do {
            try await center.add(UNNotificationRequest(identifier: id, content: c, trigger: nil))
            return true
        } catch {
            return false
        }
    }

    // Shown as a banner even with the app open: only the self-check build posts while it's in front.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .list, .sound]
    }

    // Tapping a notification opens its session.
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        if let id = response.notification.request.content.userInfo["sessionId"] as? String {
            await MainActor.run { AppModel.shared.openSession(id) }
        }
    }
}

/// While the app is closed, iOS wakes it now and then (it decides when, often every 15 minutes to
/// a few hours). Each time, the app asks the PC what happened since the last notification.
enum Refresher {
    static let id = "labs.k3.app.refresh"

    static func register() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: id, using: nil) { task in
            guard let task = task as? BGAppRefreshTask else { return }
            schedule()
            let work = Task {
                await check()
                task.setTaskCompleted(success: true)
            }
            task.expirationHandler = { work.cancel() }
        }
    }

    static func schedule() {
        let r = BGAppRefreshTaskRequest(identifier: id)
        r.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        try? BGTaskScheduler.shared.submit(r)
    }

    static func check() async {
        guard let p = Keychain.load() else { return }
        let api = PCClient(p)
        guard let host = await api.reachable(p.hosts, prefer: p.lastHost) else { return }
        guard let notes = try? await api.notes(host: host, after: Notifier.lastSeen) else { return }
        for n in notes.sorted(by: { $0.at < $1.at }) { await Notifier.shared.post(n) }
    }
}
