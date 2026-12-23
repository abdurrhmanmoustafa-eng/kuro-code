import CryptoKit
import Foundation
import Security
import UIKit

/// What the PC's QR code holds: k3labs://pair?v=1&h=<addresses>&p=<port>&c=<code>&f=<certificate sha-256>&n=<pc name>
struct PairLink {
    var hosts: [String]
    var port: Int
    var code: String
    var fingerprint: String
    var name: String

    init?(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let c = URLComponents(string: trimmed), c.scheme == "k3labs", c.host == "pair" else { return nil }
        var q: [String: String] = [:]
        for item in c.queryItems ?? [] { q[item.name] = item.value ?? "" }
        let hosts = (q["h"] ?? "").split(separator: ",").map { String($0) }.filter { !$0.isEmpty }
        guard !hosts.isEmpty, let port = Int(q["p"] ?? ""), let code = q["c"], !code.isEmpty,
              let fp = q["f"]?.lowercased(), fp.count == 64 else { return nil }
        self.hosts = hosts
        self.port = port
        self.code = code
        self.fingerprint = fp
        self.name = q["n"].flatMap { $0.isEmpty ? nil : $0 } ?? "your PC"
    }
}

/// A PC this phone is paired with. Kept in the Keychain.
struct Pairing: Codable, Equatable {
    var hosts: [String]
    var port: Int
    var fingerprint: String
    var token: String
    var deviceId: String
    var pcName: String
    var lastHost: String?
    var test: Bool?
}

enum Keychain {
    private static let service = "labs.k3.pairing"
    private static var base: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: "pc"]
    }

    static func load() -> Pairing? {
        var q = base
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return try? JSONDecoder().decode(Pairing.self, from: data)
    }

    static func save(_ p: Pairing) {
        guard let data = try? JSONEncoder().encode(p) else { return }
        delete()
        var q = base
        q[kSecValueData as String] = data
        // readable while the phone is locked, so background checks for notifications work
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(q as CFDictionary, nil)
    }

    static func delete() {
        SecItemDelete(base as CFDictionary)
    }
}

/// True when the server's certificate is exactly the one the QR code named.
func certificateMatches(_ trust: SecTrust, _ fingerprint: String) -> Bool {
    guard let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate], let leaf = chain.first else { return false }
    let der = SecCertificateCopyData(leaf) as Data
    let hex = SHA256.hash(data: der).map { String(format: "%02x", $0) }.joined()
    return hex == fingerprint.lowercased()
}

struct Note: Codable {
    var kind: String
    var sessionId: String?
    var title: String?
    var text: String?
    var at: Double
    var requestId: String?
}

struct PCError: LocalizedError {
    var message: String
    var status: Int = 0
    var errorDescription: String? { message }
}

/// Talks to Kuro Code on the PC over HTTPS, trusting only its pinned certificate.
final class PCClient: NSObject, URLSessionDelegate {
    let fingerprint: String
    let port: Int
    var token: String?
    private var session: URLSession!

    init(fingerprint: String, port: Int, token: String? = nil) {
        self.fingerprint = fingerprint
        self.port = port
        self.token = token
        super.init()
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 10
        c.waitsForConnectivity = false
        session = URLSession(configuration: c, delegate: self, delegateQueue: nil)
    }

    convenience init(_ p: Pairing) {
        self.init(fingerprint: p.fingerprint, port: p.port, token: p.token)
    }

    deinit {
        session.invalidateAndCancel()
    }

    func url(_ host: String, _ path: String) -> URL {
        URL(string: "https://\(host):\(port)\(path)")!
    }

    /// The first address that answers. The last one that worked is tried first.
    func reachable(_ hosts: [String], prefer: String? = nil) async -> String? {
        var order: [String] = []
        for h in [prefer].compactMap({ $0 }) + hosts where !order.contains(h) { order.append(h) }
        if let first = order.first, await health(first, timeout: 2.5) { return first }
        return await withTaskGroup(of: String?.self) { group in
            for h in order.dropFirst() { group.addTask { await self.health(h, timeout: 4) ? h : nil } }
            for await r in group {
                if let r {
                    group.cancelAll()
                    return r
                }
            }
            return nil
        }
    }

    func health(_ host: String, timeout: TimeInterval) async -> Bool {
        var req = URLRequest(url: url(host, "/health"))
        req.timeoutInterval = timeout
        guard let (_, res) = try? await session.data(for: req) else { return false }
        return (res as? HTTPURLResponse)?.statusCode == 200
    }

    private func call(_ host: String, _ path: String, method: String = "GET", body: Any? = nil, timeout: TimeInterval = 10) async throws -> [String: Any] {
        var req = URLRequest(url: url(host, path))
        req.httpMethod = method
        req.timeoutInterval = timeout
        if let token { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, res) = try await session.data(for: req)
        let status = (res as? HTTPURLResponse)?.statusCode ?? 0
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        if status != 200 {
            throw PCError(message: (json["error"] as? String) ?? "The PC answered \(status).", status: status)
        }
        return json
    }

    func pair(host: String, code: String, name: String, model: String) async throws -> (token: String, deviceId: String, pcName: String?) {
        let r = try await call(host, "/api/pair", method: "POST", body: ["code": code, "name": name, "model": model])
        guard let token = r["token"] as? String, let id = r["deviceId"] as? String else { throw PCError(message: "The PC sent an answer this app doesn't understand.") }
        return (token, id, r["pcName"] as? String)
    }

    func notes(host: String, after: Double) async throws -> [Note] {
        let r = try await call(host, "/api/status?after=\(Int64(after))", timeout: 15)
        guard let items = r["items"], let data = try? JSONSerialization.data(withJSONObject: items) else { return [] }
        return (try? JSONDecoder().decode([Note].self, from: data)) ?? []
    }

    /// Self-check builds only: send a picture or a finding to the PC test run.
    func report(host: String, label: String, png: Data? = nil, data: Any? = nil) async {
        var body: [String: Any] = ["label": label]
        if let png { body["png"] = png.base64EncodedString() }
        if let data { body["data"] = data }
        _ = try? await call(host, "/api/report", method: "POST", body: body, timeout: 20)
    }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust else { return (.performDefaultHandling, nil) }
        return certificateMatches(trust, fingerprint) ? (.useCredential, URLCredential(trust: trust)) : (.cancelAuthenticationChallenge, nil)
    }
}
