import SwiftUI
import UIKit

@main
struct K3LabsApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(AppModel.shared)
                .preferredColorScheme(.dark)
                .onOpenURL { AppModel.shared.handle($0) }
        }
        .onChange(of: phase) { _, p in AppModel.shared.phaseChanged(p) }
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        Notifier.shared.setUp()
        Refresher.register()
        return true
    }
}
