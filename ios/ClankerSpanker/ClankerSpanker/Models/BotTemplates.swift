import Foundation

struct BotTemplate: Identifiable, Hashable, Sendable {
    var id: String
    var name: String
    var interval: String
    var job: String

    static let all: [BotTemplate] = [
        BotTemplate(
            id: "disk-tm",
            name: "Nightly disk & Time Machine check",
            interval: "1d",
            job: """
            Check disk space with `df -h` and Time Machine status with `tmutil status` and `tmutil latestbackup`. Write a short brief of the results to the outbox. Do not change any system settings, and do not start a backup.
            """
        ),
        BotTemplate(
            id: "repo-sweep",
            name: "Repo sweep",
            interval: "1d",
            job: """
            In this project, inspect `git status` and a few recent commits (`git log -5 --oneline`). Write a short brief of what is dirty or recently changed to the outbox. Do not commit, push, or modify any files.
            """
        ),
    ]
}
