import Foundation
import Observation

/// Laster ned episoder lokalt til enheten slik at eleven kan lytte helt uten nettforbindelse.
@MainActor @Observable
final class DownloadManager {
    private(set) var downloadedIds: Set<String> = []
    private(set) var downloadingIds: Set<String> = []
    private(set) var lastError: String?

    @ObservationIgnored private let directory: URL

    init() {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        directory = support.appending(path: "LytteromDownloads", directoryHint: .isDirectory)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var mutableDir = directory
        try? mutableDir.setResourceValues(values)
        scanExisting()
    }

    func isDownloaded(_ episodeId: String) -> Bool {
        downloadedIds.contains(episodeId)
    }

    func isDownloading(_ episodeId: String) -> Bool {
        downloadingIds.contains(episodeId)
    }

    /// Returnerer lokal filadresse hvis episoden er lastet ned, ellers nil.
    func localURL(for episode: Episode) -> URL? {
        let target = fileURL(for: episode)
        return FileManager.default.fileExists(atPath: target.path) ? target : nil
    }

    func download(_ episode: Episode) async {
        guard episode.isPlayable, !isDownloaded(episode.id), !isDownloading(episode.id) else { return }
        guard let remoteURL = URL(string: episode.mediaUrl, relativeTo: AppConfig.baseURL)?.absoluteURL else {
            lastError = "Fant ikke gyldig medieadresse."
            return
        }

        downloadingIds.insert(episode.id)
        lastError = nil
        defer { downloadingIds.remove(episode.id) }

        do {
            let (tempURL, response) = try await URLSession.shared.download(from: remoteURL)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 200
            guard (200..<300).contains(status) else {
                throw APIError(message: "Kunne ikke laste ned episoden (HTTP \(status)).")
            }
            let destination = fileURL(for: episode)
            if FileManager.default.fileExists(atPath: destination.path) {
                try FileManager.default.removeItem(at: destination)
            }
            try FileManager.default.moveItem(at: tempURL, to: destination)
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            var mutableDest = destination
            try? mutableDest.setResourceValues(values)
            downloadedIds.insert(episode.id)
        } catch {
            lastError = "Kunne ikke laste ned «\(episode.title)». Sjekk nettforbindelsen."
        }
    }

    func downloadAll(in course: Course) async {
        for episode in course.orderedEpisodes where episode.isPlayable && !isDownloaded(episode.id) {
            await download(episode)
        }
    }

    func remove(_ episode: Episode) {
        let target = fileURL(for: episode)
        try? FileManager.default.removeItem(at: target)
        downloadedIds.remove(episode.id)
    }

    private func fileURL(for episode: Episode) -> URL {
        let pathPart = URL(string: episode.mediaUrl)?.path ?? episode.mediaUrl
        let ext = (pathPart as NSString).pathExtension.lowercased()
        let safeExt = ext.isEmpty ? "m4a" : ext
        let safeId = episode.id.replacingOccurrences(of: "[^a-zA-Z0-9_-]", with: "_", options: .regularExpression)
        return directory.appending(path: "\(safeId).\(safeExt)")
    }

    private func scanExisting() {
        guard let files = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) else {
            return
        }
        var ids = Set<String>()
        for url in files {
            let base = url.deletingPathExtension().lastPathComponent
            if !base.isEmpty { ids.insert(base) }
        }
        downloadedIds = ids
    }
}
