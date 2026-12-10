//
//  ClickyAnswerExtras.swift
//  leanring-buddy
//
//  Visual extras that come with an answer, besides drawings:
//    [CARD:title|one sentence|wikipedia article]  → a small card with a real photo
//    [NEXT:first|second|third]                     → follow-up suggestions under the notch
//  This file parses those tags out of the reply (so they are never spoken) and
//  loads the card's photo from Wikipedia's public summary API (no key needed;
//  only the article title the AI picked is sent, never anything from the screen).
//

import AppKit
import SwiftUI

struct ClickyPictureCard: Equatable {
    let title: String
    let sentence: String
    let wikipediaArticleTitle: String
    var photo: NSImage?
    var wikipediaSummary: String?
}

enum ClickyAnswerExtrasTagParser {
    private static let cardTagPattern = #"\[CARD:([^\]|]+)\|([^\]|]+)\|([^\]|]+)\]"#
    private static let nextStepsTagPattern = #"\[NEXT:([^\]]+)\]"#
    /// Any CARD or NEXT tag, including malformed ones, so none is ever read aloud.
    private static let anyExtrasTagPattern = #"\[(CARD|NEXT):[^\]]*\]"#

    static func extractAnswerExtras(from responseText: String) -> (
        textWithoutExtrasTags: String,
        pictureCard: ClickyPictureCard?,
        suggestedNextSteps: [String]
    ) {
        let fullRange = NSRange(responseText.startIndex..., in: responseText)

        var pictureCard: ClickyPictureCard?
        if let cardTagRegex = try? NSRegularExpression(pattern: cardTagPattern, options: [.caseInsensitive]),
           let cardMatch = cardTagRegex.firstMatch(in: responseText, range: fullRange),
           let titleRange = Range(cardMatch.range(at: 1), in: responseText),
           let sentenceRange = Range(cardMatch.range(at: 2), in: responseText),
           let articleRange = Range(cardMatch.range(at: 3), in: responseText) {
            let cardTitle = responseText[titleRange].trimmingCharacters(in: .whitespaces)
            let cardSentence = responseText[sentenceRange].trimmingCharacters(in: .whitespaces)
            let articleTitle = responseText[articleRange].trimmingCharacters(in: .whitespaces)
            if !cardTitle.isEmpty && !articleTitle.isEmpty {
                pictureCard = ClickyPictureCard(title: cardTitle, sentence: cardSentence, wikipediaArticleTitle: articleTitle)
            }
        }

        var suggestedNextSteps: [String] = []
        if let nextStepsTagRegex = try? NSRegularExpression(pattern: nextStepsTagPattern, options: [.caseInsensitive]),
           let nextStepsMatch = nextStepsTagRegex.firstMatch(in: responseText, range: fullRange),
           let nextStepsRange = Range(nextStepsMatch.range(at: 1), in: responseText) {
            suggestedNextSteps = responseText[nextStepsRange]
                .split(separator: "|")
                .map { $0.trimmingCharacters(in: .whitespaces) }
                .filter { !$0.isEmpty && $0.count <= 60 }
                .prefix(3)
                .map { String($0) }
        }

        var textWithoutExtrasTags = responseText
        if let anyExtrasTagRegex = try? NSRegularExpression(pattern: anyExtrasTagPattern, options: [.caseInsensitive]) {
            textWithoutExtrasTags = anyExtrasTagRegex
                .stringByReplacingMatches(in: responseText, range: fullRange, withTemplate: "")
                .replacingOccurrences(of: "  ", with: " ")
                .trimmingCharacters(in: .whitespacesAndNewlines)
        }

        return (textWithoutExtrasTags, pictureCard, suggestedNextSteps)
    }
}

enum WikipediaPictureLoader {
    private struct WikipediaPageSummary: Decodable {
        struct WikipediaImage: Decodable { let source: String }
        let extract: String?
        let thumbnail: WikipediaImage?
        let originalimage: WikipediaImage?
    }

    /// Fills in the card's photo and summary. Returns the card unchanged if
    /// Wikipedia has no such article or no picture.
    static func loadPhoto(for pictureCard: ClickyPictureCard) async -> ClickyPictureCard {
        var loadedPictureCard = pictureCard
        let articlePathComponent = pictureCard.wikipediaArticleTitle.replacingOccurrences(of: " ", with: "_")
        guard let encodedArticleTitle = articlePathComponent.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
              let summaryURL = URL(string: "https://en.wikipedia.org/api/rest_v1/page/summary/\(encodedArticleTitle)") else {
            return loadedPictureCard
        }

        var summaryRequest = URLRequest(url: summaryURL, timeoutInterval: 8)
        summaryRequest.setValue("Clicky/1.0 (macOS companion app)", forHTTPHeaderField: "User-Agent")

        do {
            let (summaryData, _) = try await URLSession.shared.data(for: summaryRequest)
            let pageSummary = try JSONDecoder().decode(WikipediaPageSummary.self, from: summaryData)
            loadedPictureCard.wikipediaSummary = pageSummary.extract
            if let photoAddress = pageSummary.thumbnail?.source ?? pageSummary.originalimage?.source,
               let photoURL = URL(string: photoAddress) {
                var photoRequest = URLRequest(url: photoURL, timeoutInterval: 8)
                photoRequest.setValue("Clicky/1.0 (macOS companion app)", forHTTPHeaderField: "User-Agent")
                let (photoData, _) = try await URLSession.shared.data(for: photoRequest)
                loadedPictureCard.photo = NSImage(data: photoData)
            }
        } catch {
            print("⚠️ Picture card: couldn't load \(pictureCard.wikipediaArticleTitle): \(error.localizedDescription)")
        }
        return loadedPictureCard
    }
}

// MARK: - Views shown in the main screen's overlay

/// The card with a photo, shown in the top-right of the main screen.
struct ClickyPictureCardView: View {
    let pictureCard: ClickyPictureCard

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let photo = pictureCard.photo {
                Image(nsImage: photo)
                    .resizable()
                    .aspectRatio(contentMode: .fill)
                    .frame(width: 300, height: 180)
                    .clipped()
            }
            VStack(alignment: .leading, spacing: 5) {
                Text(pictureCard.title)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundColor(.white)
                if !pictureCard.sentence.isEmpty {
                    Text(pictureCard.sentence)
                        .font(.system(size: 12))
                        .foregroundColor(.white.opacity(0.8))
                        .fixedSize(horizontal: false, vertical: true)
                }
                Text("Photo: Wikipedia")
                    .font(.system(size: 9))
                    .foregroundColor(.white.opacity(0.4))
            }
            .padding(12)
        }
        .frame(width: 300, alignment: .leading)
        .background(Color.black.opacity(0.88))
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(Color.white.opacity(0.12), lineWidth: 1)
        )
        .shadow(color: .black.opacity(0.35), radius: 14, y: 6)
    }
}

/// What Clicky is saying, shown at the bottom of the main screen while it talks.
struct ClickyCaptionView: View {
    let captionText: String

    var body: some View {
        Text(captionText)
            .font(.system(size: 17, weight: .medium))
            .foregroundColor(.white)
            .multilineTextAlignment(.center)
            .lineLimit(3)
            .padding(.horizontal, 18)
            .padding(.vertical, 10)
            .frame(maxWidth: 760)
            .background(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(Color.black.opacity(0.78))
            )
            .fixedSize(horizontal: false, vertical: true)
    }
}
