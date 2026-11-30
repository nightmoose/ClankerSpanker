import SwiftUI

struct SettingsView: View {
    @EnvironmentObject private var appState: AppState
    #if os(macOS)
    @ObservedObject private var localHost = LocalHostController.shared
    #endif

    @State private var draftName = ""
    @State private var draftURL = ""
    @State private var draftToken = ""
    @State private var editingHost: HostEndpoint?
    @State private var statusMessage: String?
    @State private var isWorking = false
    @State private var keepAwakeReminder = true
    @State private var hostUpdates: [UUID: APIClient.HostUpdateStatus] = [:]
    @State private var updatingHostId: UUID?

    var body: some View {
        NavigationStack {
            ZStack {
                DispatchBackground()
                Form {
                    Section {
                        Text("Each host is a machine running the ClankerSpanker gateway (your Mac, a client laptop, …). Profiles from every host appear as colored chips on Sessions.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                    .listRowBackground(Color.clear)

                    #if os(macOS)
                    Section("Local host (this Mac)") {
                        LabeledContent("API") {
                            Text(localHost.apiReachable ? "Up" : "Down")
                                .foregroundStyle(localHost.apiReachable ? DispatchColors.success : .secondary)
                        }
                        LabeledContent("LaunchAgent") {
                            Text(localHost.loadedAgentLabel ?? "Not loaded")
                                .font(.caption.monospaced())
                        }
                        TextField("Host package path (source)", text: $localHost.hostPackagePath)
                            .textFieldStyle(.roundedBorder)
                        HStack {
                            Button("Save path") {
                                // RFC-063: the install root is refused as a source.
                                statusMessage = localHost.savePackagePath(localHost.hostPackagePath)
                                    ? "Saved host package path"
                                    : "That is the install location, not a source. Pick your checkout's host/ folder."
                            }
                            Button("Kickstart") { Task { await localHost.start() } }
                                .disabled(localHost.apiReachable)
                            Button("Connect") {
                                Task {
                                    if let pair = await localHost.bootstrapLocalHost() {
                                        appState.saveConfiguration(
                                            hostURL: pair.url,
                                            hostToken: pair.token,
                                            xaiKey: nil
                                        )
                                        statusMessage = "Connected to \(pair.url)"
                                        await appState.refreshSessions()
                                    } else {
                                        statusMessage = localHost.lastError ?? "Could not bootstrap local host"
                                    }
                                }
                            }
                        }
                        if let err = localHost.lastError, !err.isEmpty {
                            Text(err)
                                .font(.caption)
                                .foregroundStyle(DispatchColors.danger)
                        }
                        if !localHost.logs.isEmpty {
                            Text(localHost.logs.suffix(12).joined(separator: "\n"))
                                .font(.system(.caption2, design: .monospaced))
                                .foregroundStyle(.secondary)
                                .textSelection(.enabled)
                        }
                        Text("The gateway runs as a per-user LaunchAgent (installed from Host → Install / update host, or the repo `host/scripts/install-launchd.sh`). This app never spawns node in-process, so quitting the app does not stop the gateway.")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    .listRowBackground(DispatchColors.card)
                    #endif

                    Section("Hosts") {
                        ForEach(appState.hosts) { host in
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    Text(host.name).font(.headline)
                                    Spacer()
                                    Button("Edit") {
                                        editingHost = host
                                        draftName = host.name
                                        draftURL = host.baseURL
                                        draftToken = host.loadToken()
                                    }
                                    .font(.caption.weight(.semibold))
                                }
                                Text(host.baseURL)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                Text(host.loadToken().isEmpty ? "No token" : "Token saved")
                                    .font(.caption2)
                                    .foregroundStyle(host.loadToken().isEmpty ? DispatchColors.danger : DispatchColors.success)
                                if let update = hostUpdates[host.id] {
                                    Text(update.summary)
                                        .font(.caption2)
                                        .foregroundStyle(update.canApply ? DispatchColors.success : .secondary)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                Button(updatingHostId == host.id ? "Updating…" : "Update from repo") {
                                    Task { await updateHost(host) }
                                }
                                .font(.caption.weight(.semibold))
                                .disabled(updatingHostId != nil || hostUpdates[host.id]?.canApply != true)
                            }
                            .listRowBackground(DispatchColors.card)
                            .swipeActions {
                                Button(role: .destructive) {
                                    appState.removeHost(id: host.id)
                                } label: {
                                    Label("Delete", systemImage: "trash")
                                }
                            }
                        }

                        Button {
                            editingHost = HostEndpoint(name: "", baseURL: "http://")
                            draftName = ""
                            draftURL = "http://"
                            draftToken = ""
                        } label: {
                            Label("Add host", systemImage: "plus.circle.fill")
                        }
                        .listRowBackground(DispatchColors.card)
                    }

                    if let editingHost {
                        Section(editingHost.name.isEmpty && draftName.isEmpty ? "New host" : "Edit host") {
                            TextField("Name (e.g. FullScore MBP)", text: $draftName)
                            TextField("Host URL", text: $draftURL)
                                #if os(iOS)
                                .textInputAutocapitalization(.never)
                                .keyboardType(.URL)
                                #endif
                                .autocorrectionDisabled()
                            SecureField("Host token", text: $draftToken)
                            Button {
                                Task { await saveHost(editingHost) }
                            } label: {
                                if isWorking { ProgressView() } else { Text("Save host") }
                            }
                            Button("Test this host") {
                                Task { await testHost(editingHost) }
                            }
                            Button("Cancel", role: .cancel) {
                                self.editingHost = nil
                            }
                        }
                        .listRowBackground(DispatchColors.card)
                    }

                    Section("Host terminal") {
                        Button {
                            appState.selectedTab = .terminal
                        } label: {
                            Label("Open host shell", systemImage: "terminal.fill")
                        }
                        Text("Login shell on the selected host over the same token as the app. Use it for launchctl, git, agy, and other “when you’re at the Mac” jobs.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .listRowBackground(DispatchColors.card)

                    Section("Bots") {
                        Button {
                            appState.selectedTab = .bots
                        } label: {
                            Label("Open bots", systemImage: "scope")
                        }
                        Text("Advanced, mostly-unused surface for scheduled hunter bots. Most people never need this.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .listRowBackground(DispatchColors.card)

                    Section("Connection") {
                        HStack {
                            Text("WebSocket")
                            Spacer()
                            Text(appState.connectionLabel)
                                .foregroundStyle(appState.isSocketLive ? DispatchColors.success : .secondary)
                        }
                        Text(appState.selectedHost.map { "Active: \($0.name)" } ?? "No active host")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .listRowBackground(DispatchColors.card)

                    // RFC-024: group profiles under their host so a user with
                    // two hosts can see which profiles belong to which
                    // machine (was: one flat list, "only primary host's
                    // profiles are listed" complaint).
                    if appState.boundProfiles.isEmpty {
                        Section("Profile usage") {
                            Text("Add a host and refresh to load profiles.")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                        .listRowBackground(DispatchColors.card)
                    } else {
                        ForEach(profileSections(), id: \.hostId) { section in
                            Section(section.hostName) {
                                ForEach(section.profiles) { bound in
                                    profileRow(bound)
                                }
                            }
                            .listRowBackground(DispatchColors.card)
                        }
                        Section {
                            Button {
                                Task {
                                    isWorking = true
                                    defer { isWorking = false }
                                    await appState.refreshProfileUsage()
                                    statusMessage = "Usage refreshed"
                                }
                            } label: {
                                Label(
                                    isWorking ? "Refreshing…" : "Refresh usage",
                                    systemImage: "gauge.with.dots.needle.67percent"
                                )
                            }
                            .disabled(isWorking)
                        } footer: {
                            Text("Profile chips show plan usage used this period (Claude 5h/wk, Grok weekly credits, Gemini remaining Cloud Code quota).")
                                .font(.caption2)
                        }
                        .listRowBackground(DispatchColors.card)
                    }

                    Section("Reminders") {
                        Toggle("Keep hosts reachable reminder", isOn: $keepAwakeReminder)
                    }
                    .listRowBackground(DispatchColors.card)

                    Section {
                        Button("Sign out / clear all hosts", role: .destructive) {
                            appState.clearConfiguration()
                            statusMessage = "Cleared"
                        }
                    }
                    .listRowBackground(DispatchColors.card)

                    if let statusMessage {
                        Section {
                            Text(statusMessage).font(.footnote)
                        }
                        .listRowBackground(Color.clear)
                    }

                    Section("About") {
                        LabeledContent(
                            "App",
                            value: {
                                let v = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "?"
                                let b = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "?"
                                return "ClankerSpanker \(v) (\(b))"
                            }()
                        )
                        #if os(macOS)
                        LabeledContent("Bundle", value: "com.nightmoose.clankerspanker.mac")
                        LabeledContent("Platform", value: "macOS")
                        #else
                        LabeledContent("Bundle", value: "com.nightmoose.clankerspanker")
                        LabeledContent("Platform", value: "iOS")
                        #endif
                        LabeledContent("Hosts", value: "\(appState.hosts.count)")
                        LabeledContent("Profiles", value: "\(appState.boundProfiles.count)")
                    }
                    .listRowBackground(DispatchColors.card)
                }
                .scrollContentBackground(.hidden)
            }
            // Title lives in the top tab strip; no page header.
            .navigationTitle("")
            #if os(iOS)
            .toolbar(.hidden, for: .navigationBar)
            #endif
            .onAppear {
                keepAwakeReminder = UserDefaults.standard.object(forKey: "keepAwakeReminder") as? Bool ?? true
            }
            .task { await refreshHostUpdates() }
            .onChange(of: keepAwakeReminder) { _, value in
                UserDefaults.standard.set(value, forKey: "keepAwakeReminder")
            }
            .onChange(of: appState.tabRefreshTick) { _, _ in
                guard appState.selectedTab == .settings else { return }
                Task { await appState.refreshSessions() }
            }
        }
    }

    private func refreshHostUpdates() async {
        for host in appState.hosts {
            do {
                hostUpdates[host.id] = try await appState.api.hostUpdate(host: host)
            } catch {
                hostUpdates[host.id] = APIClient.HostUpdateStatus(
                    state: "error",
                    repoDir: nil,
                    branch: nil,
                    upstream: nil,
                    behind: 0,
                    ahead: 0,
                    dirty: false,
                    summary: error.localizedDescription,
                    checkedAt: "",
                    autoUpdate: false,
                    canApply: false
                )
            }
        }
    }

    private func updateHost(_ host: HostEndpoint) async {
        updatingHostId = host.id
        defer { updatingHostId = nil }
        do {
            let result = try await appState.api.applyHostUpdate(host: host)
            statusMessage = result.ok
                ? "\(host.name) is updating. It will drop offline for a moment, then come back."
                : (result.error ?? result.status.summary)
            hostUpdates[host.id] = result.status
        } catch {
            statusMessage = "\(host.name): \(error.localizedDescription)"
        }
    }

    private func saveHost(_ base: HostEndpoint) async {
        isWorking = true
        defer { isWorking = false }
        var host = base
        host.name = draftName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "Host"
            : draftName.trimmingCharacters(in: .whitespacesAndNewlines)
        host.baseURL = draftURL
        appState.upsertHost(host, token: draftToken)
        editingHost = nil
        statusMessage = "Saved \(host.name)"
        await appState.refreshSessions()
        do {
            try await appState.api.validate(host: host)
            statusMessage = "\(host.name) reachable ✓"
        } catch {
            statusMessage = "\(host.name): \(error.localizedDescription)"
        }
    }

    private func testHost(_ base: HostEndpoint) async {
        var host = base
        if !draftURL.isEmpty { host.baseURL = draftURL }
        if !draftToken.isEmpty { host.saveToken(draftToken) }
        do {
            try await appState.api.validate(host: host)
            _ = try await appState.api.health(host: host)
            statusMessage = "\(host.name.isEmpty ? "Host" : host.name) reachable ✓"
            // Multi-host: let the pool pick up the new/edited host on the
            // next refresh; no direct socket wiring needed here.
            await appState.refreshSessions()
        } catch {
            statusMessage = error.localizedDescription
        }
    }

    /// Group `appState.boundProfiles` under their owning host so the
    /// Settings profile list uses one `Section` per host (RFC-024). Order
    /// matches the host list; hosts with no profiles collapse (no empty
    /// Section rendered).
    private struct ProfileSection: Identifiable {
        let hostId: UUID
        let hostName: String
        let profiles: [BoundProfile]
        var id: UUID { hostId }
    }

    private func profileSections() -> [ProfileSection] {
        var byHost: [UUID: [BoundProfile]] = [:]
        for b in appState.boundProfiles {
            byHost[b.host.id, default: []].append(b)
        }
        return appState.hosts.compactMap { host in
            let list = byHost[host.id] ?? []
            guard !list.isEmpty else { return nil }
            return ProfileSection(hostId: host.id, hostName: host.name, profiles: list)
        }
    }

    @ViewBuilder
    private func profileRow(_ bound: BoundProfile) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Circle().fill(bound.uiColor).frame(width: 8, height: 8)
                Text(bound.displayName)
                    .font(.subheadline.weight(.semibold))
                Text(bound.backendLabel)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                Spacer()
                if let can = bound.profile.usage?.canWork {
                    Text(can ? "Ready" : "Exhausted")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(can ? DispatchColors.success : DispatchColors.danger)
                }
            }
            if let usage = bound.profile.usage {
                Text(usage.shortLabel)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(usage.trafficColor)
                if let email = usage.accountEmail {
                    Text(email)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                if let err = usage.error, !err.isEmpty {
                    Text(err)
                        .font(.caption2)
                        .foregroundStyle(DispatchColors.danger)
                        .lineLimit(2)
                }
                if usage.canWork == false || usage.status == "error" || usage.status == "unknown" {
                    if bound.profile.isClaude {
                        Button {
                            Task {
                                isWorking = true
                                defer { isWorking = false }
                                do {
                                    let res = try await appState.api.loginProfile(
                                        id: bound.profile.id,
                                        host: bound.host,
                                        email: usage.accountEmail
                                    )
                                    statusMessage = res.message ?? res.error ?? "Login started"
                                } catch {
                                    statusMessage = error.localizedDescription
                                }
                            }
                        } label: {
                            Label("Sign in on this Mac…", systemImage: "arrow.up.forward.app")
                                .font(.caption.weight(.semibold))
                        }
                        .buttonStyle(.bordered)
                    }
                }
            } else {
                Text(bound.profile.hasCredentials == true ? "Usage not loaded yet" : "No credentials")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }
}
