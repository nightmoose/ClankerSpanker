import XCTest
@testable import ClankerSpankerMac

/// RFC-046: first Swift tests. Host identity is what multi-host routing and
/// QR re-pairing (RFC-024/026/035) hang on.
final class HostEndpointTests: XCTestCase {
    func testNormalizeBaseURLDropsPathQueryAndTrailingSlash() {
        XCTAssertEqual(HostEndpoint.normalizeBaseURL(" http://100.64.0.10:8787/setup?x=1 "), "http://100.64.0.10:8787")
        // Case is kept here; matching is case-insensitive via endpointKey.
        XCTAssertEqual(HostEndpoint.normalizeBaseURL("http://My-Host.local:8787/"), "http://My-Host.local:8787")
    }

    func testEndpointKeyIsCaseInsensitiveAndFillsDefaultPort() {
        XCTAssertEqual(HostEndpoint(name: "a", baseURL: "http://MAC.local:8787").endpointKey, "mac.local:8787")
        XCTAssertEqual(HostEndpoint(name: "a", baseURL: "https://host.ts.net").endpointKey, "host.ts.net:443")
        XCTAssertEqual(HostEndpoint(name: "a", baseURL: "http://host").endpointKey, "host:80")
    }

    func testConfigureLinkMatchesExistingHostByAddress() {
        let primary = HostEndpoint(name: "Primary", baseURL: "http://100.64.0.10:8787")
        let secondaryHost = HostEndpoint(name: "Secondary", baseURL: "http://100.64.0.20:8787")
        let rescan = HostEndpoint(name: "my-mac", baseURL: "http://100.64.0.10:8787/")
        XCTAssertEqual(AppState.existingHost(matching: rescan, in: [primary, secondaryHost])?.id, primary.id)

        let newHost = HostEndpoint(name: "new", baseURL: "http://100.64.0.50:8787")
        XCTAssertNil(AppState.existingHost(matching: newHost, in: [primary, secondaryHost]))
    }

    // MARK: - Port migration (8787 → 6996)

    func testMigratedDefaultPortURLOnlyAppliesToTheLegacyPort() {
        XCTAssertEqual(
            HostEndpoint(name: "a", baseURL: "http://100.64.0.10:8787").migratedDefaultPortURL,
            "http://100.64.0.10:6996"
        )
        // Already on the new default, or on some other port entirely: nothing to migrate.
        XCTAssertNil(HostEndpoint(name: "a", baseURL: "http://100.64.0.10:6996").migratedDefaultPortURL)
        XCTAssertNil(HostEndpoint(name: "a", baseURL: "http://100.64.0.10:9000").migratedDefaultPortURL)
    }

    func testMigrateLegacyPortsKeepsTheNewAddressOnlyWhenItAnswers() async {
        let reachable = HostEndpoint(name: "Reachable", baseURL: "http://100.64.0.10:8787")
        let unreachable = HostEndpoint(name: "Unreachable", baseURL: "http://100.64.0.20:8787")
        let alreadyCurrent = HostEndpoint(name: "Current", baseURL: "http://100.64.0.30:6996")

        let migrated = await HostStore.migrateLegacyPorts(
            hosts: [reachable, unreachable, alreadyCurrent]
        ) { candidate in
            candidate.baseURL == "http://100.64.0.10:6996"
        }

        XCTAssertEqual(migrated[0].baseURL, "http://100.64.0.10:6996")
        XCTAssertEqual(migrated[1].baseURL, "http://100.64.0.20:8787")
        XCTAssertEqual(migrated[2].baseURL, "http://100.64.0.30:6996")

        HostStore.saveHosts([]) // avoid leaking into other tests via UserDefaults
    }

    func testMigrateLegacyPortsIsANoOpWhenNothingNeedsIt() async {
        let current = HostEndpoint(name: "Current", baseURL: "http://100.64.0.30:6996")
        var probed = false
        let migrated = await HostStore.migrateLegacyPorts(hosts: [current]) { _ in
            probed = true
            return true
        }
        XCTAssertFalse(probed)
        XCTAssertEqual(migrated, [current])
    }
}
