import Foundation
import Security

/// Schmaler Keychain-Wrapper für EIN Geheimnis (den Session-Blob mit dem
/// Bearer-Token). Ablage als generisches Passwort, Zugriffsklasse
/// `WhenUnlockedThisDeviceOnly`: kein iCloud-Keychain-Sync, nicht in einem
/// (auch unverschlüsselten) Backup, nur lesbar solange das Gerät entsperrt ist.
///
/// Warum Keychain statt UserDefaults: UserDefaults liegt als Klartext-Plist im
/// App-Container und landet im Gerät-Backup — ein echter Produktions-Token
/// (Vorstand/Betreiber) wäre damit aus einem Backup oder per Dateizugriff
/// auslesbar. Auf einer Plattform mit vielen Kinderdaten ist das nicht
/// hinnehmbar.
enum KeychainStore {
    /// Speichert `data` unter (service, account). Ein vorhandener Eintrag wird
    /// zuvor entfernt (Keychain hat kein „upsert").
    @discardableResult
    static func save(_ data: Data, service: String, account: String) -> Bool {
        let base: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(base as CFDictionary)
        var add = base
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        return SecItemAdd(add as CFDictionary, nil) == errSecSuccess
    }

    static func load(service: String, account: String) -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess else { return nil }
        return item as? Data
    }

    static func delete(service: String, account: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
    }
}
