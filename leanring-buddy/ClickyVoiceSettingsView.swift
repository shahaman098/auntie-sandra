//
//  ClickyVoiceSettingsView.swift
//  leanring-buddy
//
//  Voice picker and speed slider, shared by the menu bar panel and the notch panel's
//  Settings tab.
//

import SwiftUI

struct ClickyVoiceSettingsView: View {
    @ObservedObject var companionManager: CompanionManager

    /// Kokoro voices for the voice picker: (voice id the local proxy's Kokoro
    /// helper accepts, label shown in the picker). The proxy speaks with Kokoro,
    /// a local neural voice, so these replace the robotic macOS `say` voices.
    /// Ordered roughly from most to least natural-sounding.
    static let kokoroSpeechVoiceChoices: [(voiceIdentifier: String, displayLabel: String)] = [
        ("af_heart", "Heart (US, female)"),
        ("af_bella", "Bella (US, female)"),
        ("af_nicole", "Nicole (US, female, soft)"),
        ("af_sarah", "Sarah (US, female)"),
        ("am_michael", "Michael (US, male)"),
        ("am_fenrir", "Fenrir (US, male)"),
        ("am_puck", "Puck (US, male)"),
        ("bf_emma", "Emma (UK, female)"),
        ("bf_isabella", "Isabella (UK, female)"),
        ("bm_george", "George (UK, male)"),
        ("bm_fable", "Fable (UK, male)"),
    ]

    var body: some View {
        VStack(spacing: 6) {
            HStack {
                Text("Voice")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundColor(DS.Colors.textSecondary)

                Spacer()

                Picker("", selection: Binding(
                    // A voice saved before the switch to Kokoro (e.g. "Samantha") is not
                    // in the list; show it as the default, which is what the proxy uses for it.
                    get: {
                        let savedVoiceName = companionManager.selectedSpeechVoiceName
                        let isSavedVoiceAKokoroChoice = Self.kokoroSpeechVoiceChoices.contains { $0.voiceIdentifier == savedVoiceName }
                        return isSavedVoiceAKokoroChoice ? savedVoiceName : ""
                    },
                    set: { companionManager.setSelectedSpeechVoiceName($0) }
                )) {
                    // An empty name lets the proxy use its default Kokoro voice (Heart).
                    Text("Default (Heart)").tag("")
                    ForEach(Self.kokoroSpeechVoiceChoices, id: \.voiceIdentifier) { voiceChoice in
                        Text(voiceChoice.displayLabel).tag(voiceChoice.voiceIdentifier)
                    }
                }
                .labelsHidden()
                .pickerStyle(.menu)
                .frame(width: 170)
                .pointerCursor()
            }

            HStack {
                Text("Speed")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundColor(DS.Colors.textSecondary)

                Slider(
                    value: Binding(
                        get: { companionManager.speechRateMultiplier },
                        set: { companionManager.setSpeechRateMultiplier($0) }
                    ),
                    in: 0.5...1.5,
                    step: 0.1
                )
                .tint(DS.Colors.accent)
                .pointerCursor()

                Text(String(format: "%.1fx", companionManager.speechRateMultiplier))
                    .font(.system(size: 11, weight: .medium).monospacedDigit())
                    .foregroundColor(DS.Colors.textTertiary)
                    .frame(width: 34, alignment: .trailing)
            }
        }
        .padding(.vertical, 4)
    }
}
