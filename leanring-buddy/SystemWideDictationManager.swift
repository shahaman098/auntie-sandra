//
//  SystemWideDictationManager.swift
//  leanring-buddy
//
//  Dictation into any app: hold ctrl + shift, speak, let go, and the words are typed
//  into whatever text field has focus. This is separate from push-to-talk
//  (ctrl + option): dictated text never goes to the AI, the proxy or Clicky's memory.
//  Speech is recognised on-device with Apple Speech when the Mac supports it.
//
//  The text is inserted by putting it on the pasteboard and sending ⌘V, then putting
//  the user's previous clipboard back. That works in almost every app, unlike typing
//  synthetic key events one character at a time.
//

import AppKit
import AVFoundation
import Combine
import CoreGraphics
import Foundation
import Speech

final class SystemWideDictationManager: ObservableObject {
    @Published private(set) var isDictating = false
    @Published private(set) var liveDictationTranscript = ""

    static let dictationShortcutDisplayText = "ctrl + shift"

    // Exactly these modifiers must be held. ctrl + shift + another key (ctrl + shift + tab)
    // is a normal shortcut, so any key press while they are held cancels the dictation.
    private let dictationModifierFlags: NSEvent.ModifierFlags = [.control, .shift]
    private let modifiersThatMustNotBeHeld: NSEvent.ModifierFlags = [.option, .command, .function]

    private var dictationEventTap: CFMachPort?
    private var dictationEventTapRunLoopSource: CFRunLoopSource?
    private var areDictationModifiersHeld = false

    private let dictationAudioEngine = AVAudioEngine()
    private var dictationRecognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var dictationRecognitionTask: SFSpeechRecognitionTask?
    private var hasInsertedCurrentDictation = false
    private var finalTranscriptFallbackWorkItem: DispatchWorkItem?
    private var pendingDictationStartWorkItem: DispatchWorkItem?

    /// Returns true while Clicky's own push-to-talk is active, so the two never share the mic.
    var isPushToTalkActive: () -> Bool = { false }

    deinit {
        stop()
    }

    // MARK: - Shortcut

    func start() {
        guard dictationEventTap == nil else { return }

        let monitoredEventTypes: [CGEventType] = [.flagsChanged, .keyDown]
        let eventMask = monitoredEventTypes.reduce(CGEventMask(0)) { currentMask, eventType in
            currentMask | (CGEventMask(1) << eventType.rawValue)
        }

        let eventTapCallback: CGEventTapCallBack = { _, eventType, event, userInfo in
            guard let userInfo else { return Unmanaged.passUnretained(event) }
            let systemWideDictationManager = Unmanaged<SystemWideDictationManager>
                .fromOpaque(userInfo)
                .takeUnretainedValue()
            systemWideDictationManager.handleDictationShortcutEvent(eventType: eventType, event: event)
            return Unmanaged.passUnretained(event)
        }

        guard let dictationEventTap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .listenOnly,
            eventsOfInterest: eventMask,
            callback: eventTapCallback,
            userInfo: Unmanaged.passUnretained(self).toOpaque()
        ) else {
            print("⚠️ Dictation: couldn't create CGEvent tap")
            return
        }

        guard let dictationEventTapRunLoopSource = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, dictationEventTap, 0) else {
            CFMachPortInvalidate(dictationEventTap)
            return
        }

        self.dictationEventTap = dictationEventTap
        self.dictationEventTapRunLoopSource = dictationEventTapRunLoopSource
        CFRunLoopAddSource(CFRunLoopGetMain(), dictationEventTapRunLoopSource, .commonModes)
        CGEvent.tapEnable(tap: dictationEventTap, enable: true)
    }

    func stop() {
        cancelDictation()
        if let dictationEventTapRunLoopSource {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), dictationEventTapRunLoopSource, .commonModes)
            self.dictationEventTapRunLoopSource = nil
        }
        if let dictationEventTap {
            CFMachPortInvalidate(dictationEventTap)
            self.dictationEventTap = nil
        }
    }

    /// Runs on the main run loop (the tap's source is added to CFRunLoopGetMain()).
    private func handleDictationShortcutEvent(eventType: CGEventType, event: CGEvent) {
        if eventType == .tapDisabledByTimeout || eventType == .tapDisabledByUserInput {
            if let dictationEventTap { CGEvent.tapEnable(tap: dictationEventTap, enable: true) }
            return
        }

        if eventType == .keyDown {
            // A real ctrl + shift + key shortcut: not dictation. Modifier keys themselves
            // (key codes 54–63) can arrive as key-down events from some tools; ignore those.
            let pressedKeyCode = event.getIntegerValueField(.keyboardEventKeycode)
            let isModifierKey = (54...63).contains(pressedKeyCode)
            if areDictationModifiersHeld && !isModifierKey {
                print("🎙️ Dictation: cancelled, ctrl + shift was part of a shortcut")
                pendingDictationStartWorkItem?.cancel()
                pendingDictationStartWorkItem = nil
                areDictationModifiersHeld = false
                cancelDictation()
            }
            return
        }

        let currentModifierFlags = NSEvent.ModifierFlags(rawValue: UInt(event.flags.rawValue))
            .intersection(.deviceIndependentFlagsMask)
        let areOnlyDictationModifiersHeld = currentModifierFlags.contains(dictationModifierFlags)
            && currentModifierFlags.intersection(modifiersThatMustNotBeHeld).isEmpty

        if areOnlyDictationModifiersHeld && !areDictationModifiersHeld {
            areDictationModifiersHeld = true
            print("🎙️ Dictation: ctrl + shift held")
            // Wait a moment before turning the mic on: in ctrl + shift + tab and similar
            // shortcuts the next key follows within this time and cancels instead.
            let dictationStartWorkItem = DispatchWorkItem { [weak self] in
                guard let self, self.areDictationModifiersHeld else { return }
                self.beginDictation()
            }
            pendingDictationStartWorkItem = dictationStartWorkItem
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.2, execute: dictationStartWorkItem)
        } else if !areOnlyDictationModifiersHeld && areDictationModifiersHeld {
            areDictationModifiersHeld = false
            pendingDictationStartWorkItem?.cancel()
            pendingDictationStartWorkItem = nil
            finishDictation()
        }
    }

    // MARK: - Recording

    private func beginDictation() {
        guard !isDictating, !isPushToTalkActive() else { return }
        guard SFSpeechRecognizer.authorizationStatus() == .authorized,
              AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
            print("⚠️ Dictation: needs microphone and speech recognition permission")
            return
        }
        guard let speechRecognizer = SFSpeechRecognizer(locale: Locale.autoupdatingCurrent) ?? SFSpeechRecognizer(),
              speechRecognizer.isAvailable else {
            print("⚠️ Dictation: speech recognition isn't available right now")
            return
        }

        let recognitionRequest = SFSpeechAudioBufferRecognitionRequest()
        recognitionRequest.shouldReportPartialResults = true
        recognitionRequest.taskHint = .dictation
        recognitionRequest.addsPunctuation = true
        if speechRecognizer.supportsOnDeviceRecognition {
            recognitionRequest.requiresOnDeviceRecognition = true
        }

        do {
            try Self.startCapturingMicrophone(into: recognitionRequest, using: dictationAudioEngine)
        } catch {
            print("⚠️ Dictation: couldn't start the microphone: \(error.localizedDescription)")
            return
        }

        print("🎙️ Dictation: listening (on-device: \(recognitionRequest.requiresOnDeviceRecognition))")
        dictationRecognitionRequest = recognitionRequest
        hasInsertedCurrentDictation = false
        liveDictationTranscript = ""
        isDictating = true

        dictationRecognitionTask = speechRecognizer.recognitionTask(with: recognitionRequest) { [weak self] recognitionResult, recognitionError in
            DispatchQueue.main.async {
                self?.handleDictationRecognition(recognitionResult: recognitionResult, recognitionError: recognitionError)
            }
        }
    }

    /// Kept out of the main actor: the tap block is called on the audio thread.
    nonisolated private static func startCapturingMicrophone(
        into recognitionRequest: SFSpeechAudioBufferRecognitionRequest,
        using audioEngine: AVAudioEngine
    ) throws {
        let microphoneInputNode = audioEngine.inputNode
        let microphoneInputFormat = microphoneInputNode.outputFormat(forBus: 0)
        microphoneInputNode.removeTap(onBus: 0)
        microphoneInputNode.installTap(onBus: 0, bufferSize: 1024, format: microphoneInputFormat) { microphoneBuffer, _ in
            recognitionRequest.append(microphoneBuffer)
        }
        audioEngine.prepare()
        try audioEngine.start()
    }

    private func stopMicrophone() {
        dictationAudioEngine.stop()
        dictationAudioEngine.inputNode.removeTap(onBus: 0)
    }

    private func finishDictation() {
        guard isDictating else { return }
        stopMicrophone()
        dictationRecognitionRequest?.endAudio()

        // Apple Speech usually sends a final result right after endAudio. If it doesn't,
        // insert what was heard so far.
        let finalTranscriptFallbackWorkItem = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.insertDictatedTextIfNeeded(self.liveDictationTranscript)
        }
        self.finalTranscriptFallbackWorkItem = finalTranscriptFallbackWorkItem
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5, execute: finalTranscriptFallbackWorkItem)
    }

    private func cancelDictation() {
        guard isDictating else { return }
        hasInsertedCurrentDictation = true
        stopMicrophone()
        endRecognition()
    }

    private func endRecognition() {
        finalTranscriptFallbackWorkItem?.cancel()
        finalTranscriptFallbackWorkItem = nil
        dictationRecognitionTask?.cancel()
        dictationRecognitionTask = nil
        dictationRecognitionRequest = nil
        isDictating = false
        liveDictationTranscript = ""
    }

    private func handleDictationRecognition(recognitionResult: SFSpeechRecognitionResult?, recognitionError: Error?) {
        guard isDictating else { return }
        if let recognitionResult {
            liveDictationTranscript = recognitionResult.bestTranscription.formattedString
            if recognitionResult.isFinal {
                insertDictatedTextIfNeeded(liveDictationTranscript)
                return
            }
        }
        if recognitionError != nil && !areDictationModifiersHeld {
            insertDictatedTextIfNeeded(liveDictationTranscript)
        }
    }

    private func insertDictatedTextIfNeeded(_ dictatedText: String) {
        guard !hasInsertedCurrentDictation else { return }
        hasInsertedCurrentDictation = true
        endRecognition()

        let trimmedDictatedText = dictatedText.trimmingCharacters(in: .whitespacesAndNewlines)
        print("🎙️ Dictation: inserting \(trimmedDictatedText.count) characters")
        guard !trimmedDictatedText.isEmpty else { return }
        Self.pasteTextIntoFrontmostApp(trimmedDictatedText)
    }

    // MARK: - Insertion

    /// Puts the text on the pasteboard, sends ⌘V to the app in front, then restores
    /// every item that was on the clipboard before.
    static func pasteTextIntoFrontmostApp(_ textToInsert: String) {
        let generalPasteboard = NSPasteboard.general
        let previousPasteboardItems: [[NSPasteboard.PasteboardType: Data]] = (generalPasteboard.pasteboardItems ?? []).map { pasteboardItem in
            var dataByPasteboardType: [NSPasteboard.PasteboardType: Data] = [:]
            for pasteboardType in pasteboardItem.types {
                if let pasteboardData = pasteboardItem.data(forType: pasteboardType) {
                    dataByPasteboardType[pasteboardType] = pasteboardData
                }
            }
            return dataByPasteboardType
        }

        generalPasteboard.clearContents()
        let dictatedTextItem = NSPasteboardItem()
        dictatedTextItem.setString(textToInsert, forType: .string)
        // Tells clipboard-history apps not to keep this temporary entry.
        dictatedTextItem.setString("", forType: NSPasteboard.PasteboardType("org.nspasteboard.TransientType"))
        generalPasteboard.writeObjects([dictatedTextItem])
        let pasteboardChangeCountAfterDictation = generalPasteboard.changeCount

        let commandVKeyCode: CGKeyCode = 9
        let keyboardEventSource = CGEventSource(stateID: .combinedSessionState)
        // The user may still be holding ctrl/shift; the event's own flags are exactly ⌘ only.
        let commandVKeyDown = CGEvent(keyboardEventSource: keyboardEventSource, virtualKey: commandVKeyCode, keyDown: true)
        let commandVKeyUp = CGEvent(keyboardEventSource: keyboardEventSource, virtualKey: commandVKeyCode, keyDown: false)
        commandVKeyDown?.flags = .maskCommand
        commandVKeyUp?.flags = .maskCommand
        commandVKeyDown?.post(tap: .cghidEventTap)
        commandVKeyUp?.post(tap: .cghidEventTap)

        // Give the target app time to read the pasteboard before putting the old one back.
        // If something else changed the clipboard meanwhile, leave it alone.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) {
            guard generalPasteboard.changeCount == pasteboardChangeCountAfterDictation else { return }
            generalPasteboard.clearContents()
            let restoredPasteboardItems = previousPasteboardItems.map { dataByPasteboardType in
                let restoredPasteboardItem = NSPasteboardItem()
                for (pasteboardType, pasteboardData) in dataByPasteboardType {
                    restoredPasteboardItem.setData(pasteboardData, forType: pasteboardType)
                }
                return restoredPasteboardItem
            }
            if !restoredPasteboardItems.isEmpty {
                generalPasteboard.writeObjects(restoredPasteboardItems)
            }
        }
    }
}
