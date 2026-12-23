import SwiftUI
import UIKit
import WebKit

/// The Kuro Code interface, served by the PC. The page's bridge script (electron/remote-bridge.js)
/// gives it the same window.k3 the desktop has, over HTTPS; this view adds the native pieces.
struct WebShell: UIViewRepresentable {
    let pairing: Pairing
    let host: String
    let selfcheck: Bool

    func makeCoordinator() -> Coordinator {
        Coordinator(host: host, port: pairing.port, fingerprint: pairing.fingerprint)
    }

    func makeUIView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = []
        cfg.applicationNameForUserAgent = "K3LabsApp/1.3"
        let content = WKUserContentController()
        var boot: [String: Any] = ["token": pairing.token, "selfcheck": selfcheck, "pcName": pairing.pcName]
        boot["app"] = Bundle.main.infoDictionary?["CFBundleShortVersionString"] ?? ""
        let json = String(decoding: (try? JSONSerialization.data(withJSONObject: boot)) ?? Data("{}".utf8), as: UTF8.self)
        content.addUserScript(WKUserScript(source: "window.__K3_REMOTE = \(json);", injectionTime: .atDocumentStart, forMainFrameOnly: true))
        if selfcheck {
            // The self-check script lives on the PC, next to the test run that reads its results.
            let loader = "(function(){var s=document.createElement('script');s.src='/selfcheck.js?'+Date.now();document.head.appendChild(s);})();"
            content.addUserScript(WKUserScript(source: loader, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        }
        content.add(WeakHandler(context.coordinator), name: "k3")
        cfg.userContentController = content

        let web = WKWebView(frame: .zero, configuration: cfg)
        web.isOpaque = false
        web.backgroundColor = .k3Bg
        web.scrollView.backgroundColor = .k3Bg
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.scrollView.bounces = false
        web.scrollView.isScrollEnabled = false
        web.allowsLinkPreview = false
        web.allowsBackForwardNavigationGestures = false
        if #available(iOS 16.4, *) { web.isInspectable = true }
        web.navigationDelegate = context.coordinator
        web.uiDelegate = context.coordinator
        context.coordinator.web = web
        AppModel.shared.web = web
        web.load(URLRequest(url: URL(string: "https://\(host):\(pairing.port)/")!))
        return web
    }

    func updateUIView(_ web: WKWebView, context: Context) {}

    static func dismantleUIView(_ web: WKWebView, coordinator: Coordinator) {
        web.configuration.userContentController.removeScriptMessageHandler(forName: "k3")
        web.stopLoading()
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        let host: String
        let port: Int
        let fingerprint: String
        weak var web: WKWebView?

        init(host: String, port: Int, fingerprint: String) {
            self.host = host
            self.port = port
            self.fingerprint = fingerprint
        }

        private func isOurs(_ url: URL?) -> Bool {
            url?.host == host && url?.port == port
        }

        // Only the PC's own certificate, the one the QR code named, is trusted.
        func webView(_ webView: WKWebView, didReceive challenge: URLAuthenticationChallenge,
                     completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
            guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
                  let trust = challenge.protectionSpace.serverTrust else {
                completionHandler(.performDefaultHandling, nil)
                return
            }
            if challenge.protectionSpace.host == host {
                if certificateMatches(trust, fingerprint) {
                    completionHandler(.useCredential, URLCredential(trust: trust))
                } else {
                    completionHandler(.cancelAuthenticationChallenge, nil)
                }
            } else {
                completionHandler(.performDefaultHandling, nil)
            }
        }

        // Links to other sites open in Safari.
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard let url = action.request.url else {
                decisionHandler(.cancel)
                return
            }
            if isOurs(url) || ["about", "blob", "data"].contains(url.scheme ?? "") || action.targetFrame?.isMainFrame == false {
                decisionHandler(.allow)
                return
            }
            if ["http", "https", "mailto", "tel"].contains(url.scheme ?? "") { UIApplication.shared.open(url) }
            decisionHandler(.cancel)
        }

        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                     for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            if let url = action.request.url, ["http", "https"].contains(url.scheme ?? "") { UIApplication.shared.open(url) }
            return nil
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            failed(error)
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            failed(error)
        }

        private func failed(_ error: Error) {
            let e = error as NSError
            if e.domain == NSURLErrorDomain && e.code == NSURLErrorCancelled { return }
            Task { @MainActor in AppModel.shared.webFailed() }
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            webView.reload()
        }

        // Voice mode and voice messages: the microphone, for the PC's own page only.
        func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo,
                     type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
            decisionHandler(origin.host == host ? .grant : .deny)
        }

        func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
                     completionHandler: @escaping () -> Void) {
            let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
            present(a) ?? completionHandler()
        }

        func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
                     completionHandler: @escaping (Bool) -> Void) {
            let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            a.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
            a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
            present(a) ?? completionHandler(false)
        }

        private func present(_ vc: UIViewController) -> Void? {
            guard var top = web?.window?.rootViewController else { return nil }
            while let p = top.presentedViewController { top = p }
            top.present(vc, animated: true)
            return ()
        }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard let body = message.body as? [String: Any], isOurs(message.frameInfo.request.url) || message.frameInfo.isMainFrame else { return }
            Task { @MainActor in AppModel.shared.message(body) }
        }
    }
}

/// WKUserContentController keeps its handlers alive; this keeps the coordinator from being one of them.
final class WeakHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        target?.userContentController(c, didReceive: m)
    }
}
