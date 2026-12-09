import Foundation
#if canImport(Security)
import Security
#endif

/// Where a paired device keeps its token. The desktop token from `/api/desktop/bootstrap` is never stored
/// (it lives only in the running app, like the Tauri shell); a phone's paired token goes to the Keychain.
public protocol TokenStore: AnyObject {
    func token(for baseURL: URL) -> String?
    func setToken(_ token: String?, for baseURL: URL)
}

public extension TokenStore {
    /// One entry per Core address: scheme://host:port.
    static func account(for url: URL) -> String {
        let port = url.port.map { ":\($0)" } ?? ""
        return "\(url.scheme ?? "http")://\(url.host ?? "")\(port)"
    }
}

public final class MemoryTokenStore: TokenStore {
    private var values: [String: String] = [:]
    public init() {}
    public func token(for baseURL: URL) -> String? { values[Self.account(for: baseURL)] }
    public func setToken(_ token: String?, for baseURL: URL) { values[Self.account(for: baseURL)] = token }
}

#if canImport(Security)
public final class KeychainTokenStore: TokenStore {
    private let service: String
    public init(service: String = "ai.crane.native.device-token") { self.service = service }

    private func query(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service,
         kSecAttrAccount as String: account]
    }

    public func token(for baseURL: URL) -> String? {
        var q = query(Self.account(for: baseURL))
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return nil }
        return String(data: d, encoding: .utf8)
    }

    public func setToken(_ token: String?, for baseURL: URL) {
        let q = query(Self.account(for: baseURL))
        SecItemDelete(q as CFDictionary)
        guard let token, let d = token.data(using: .utf8) else { return }
        var add = q
        add[kSecValueData as String] = d
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(add as CFDictionary, nil)
    }
}
#endif
