import Foundation

struct Bot: Codable, Identifiable, Hashable, Sendable {
    let id: String
    var name: String
    var enabled: Bool
    var profileId: String
    var projectId: String
    var job: String
    var interval: String
    var tools: [String]
    var maxTurnsPerRun: Int
    var lastRunAt: String?
    var lastSessionId: String?
    /// RFC-024: client-side stamp of the host that returned this bot.
    /// Not on the wire; used to route mutations back to the right host
    /// when the list is merged across multiple hosts.
    var hostId: String?

    /// Composite id for cross-host uniqueness. Two hosts can name-collide on
    /// bot ids (slug from bot name); the route key keeps them distinct.
    var routeKey: String { "\(hostId ?? "").\(id)" }

    var lastRunDate: Date? {
        guard let lastRunAt else { return nil }
        return ISO8601DateFormatter.flexible.date(from: lastRunAt)
    }
}

struct BotsResponse: Codable, Sendable {
    var bots: [Bot]
}

struct BotEnvelope: Codable, Sendable {
    var bot: Bot
    var lastSession: SessionSummary?
}

struct BotRunResponse: Codable, Sendable {
    var session: SessionSummary
    var bot: Bot?
}

struct BotOutboxResponse: Codable, Sendable {
    var botId: String
    var cwd: String
    var items: [BotOutboxItem]
}

struct BotOutboxItem: Codable, Identifiable, Hashable, Sendable {
    var filename: String
    var relPath: String
    var updatedAt: String
    var bytes: Int
    var content: String

    var id: String { relPath }

    var updatedDate: Date? { ISO8601DateFormatter.flexible.date(from: updatedAt) }
}

struct BotPatch: Codable, Sendable {
    var enabled: Bool?
    var job: String?
    var interval: String?
    var name: String?
}

struct BotCreate: Codable, Sendable {
    var name: String
    var profileId: String
    var projectId: String
    var job: String
    var interval: String
    var enabled: Bool
}

enum BotSchedule {
    static let presets = ["15m", "30m", "1h", "6h", "12h", "1d"]

    static func label(_ raw: String) -> String {
        switch raw {
        case "15m": return "Every 15 minutes"
        case "30m": return "Every 30 minutes"
        case "1h": return "Every hour"
        case "6h": return "Every 6 hours"
        case "12h": return "Every 12 hours"
        case "1d": return "Every day"
        default: return "Every \(raw)"
        }
    }

    /// Same units as host `parseIntervalMs` (`host/src/bot/store.ts`).
    static func intervalMs(_ raw: String) -> TimeInterval? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let unitChar = trimmed.last, "smhdSMHD".contains(unitChar) else { return nil }
        let numberPart = trimmed.dropLast().trimmingCharacters(in: .whitespaces)
        guard let n = TimeInterval(numberPart), n > 0, numberPart.allSatisfy(\.isNumber) else { return nil }
        switch unitChar.lowercased() {
        case "s": return n * 1_000
        case "m": return n * 60_000
        case "h": return n * 3_600_000
        case "d": return n * 86_400_000
        default: return nil
        }
    }

    static func lastRunLabel(_ lastRunAt: Date?) -> String {
        if let lastRunAt {
            return lastRunAt.formatted(.relative(presentation: .named))
        }
        return "Never run"
    }

    /// Matches host `BotScheduler.tick()`: disabled bots are not scheduled;
    /// enabled bots with no/invalid lastRunAt fire on the next 30s tick;
    /// otherwise next = lastRunAt + interval, or "soon" if that instant has passed.
    static func nextRunLabel(enabled: Bool, interval: String, lastRunAt: Date?, now: Date = Date()) -> String {
        guard enabled else { return "Paused" }
        guard let intervalMs = intervalMs(interval) else { return "—" }
        guard let lastRunAt else { return "Soon" }
        let next = lastRunAt.addingTimeInterval(intervalMs / 1000)
        if next <= now { return "Soon" }
        return next.formatted(.relative(presentation: .named))
    }
}

struct BotRunBody: Codable, Sendable {
    var note: String?
}
