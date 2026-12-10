//
//  NotchPanel.swift
//  leanring-buddy
//
//  Mybro's notch panel: a small black tab in the notch area at the top of the main
//  (menu bar) screen. Hovering it expands it into a panel with four tabs:
//    Chat      — recent questions and answers (from the proxy's memory), plus a box to type
//    Agents    — what Mybro's helper is doing, its queue and recent results, and Stop
//    Apps      — online services the agent can use (OAuth sign-in) and the built-in Mac apps
//    Settings  — voice, speed, shortcuts, show-cursor, check for updates, quit
//  Chat, Agents and Apps read the local proxy's GET routes (/history, /agent/status,
//  /connectors), so the panel shows the proxy's real state.
//

import AppKit
import Combine
import SwiftUI

// MARK: - Window

/// Borderless panel that can take keyboard focus (for the chat box) without
/// activating Mybro, like Spotlight.
private final class NotchFloatingPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

@MainActor
final class NotchPanelManager {
    private let companionManager: CompanionManager
    private let notchPanelState: NotchPanelState
    private var notchFloatingPanel: NotchFloatingPanel?
    private var mouseLocationPollingTimer: Timer?
    private var mouseLeftExpandedPanelAt: Date?
    private var mouseEnteredCollapsedTabAt: Date?
    private var screenParametersObserver: NSObjectProtocol?
    /// Clickable strip of follow-up suggestions just under the notch.
    private var nextStepsPanel: NSPanel?
    private var nextStepsCancellable: AnyCancellable?

    private static let expandedPanelSize = NSSize(width: 560, height: 400)

    init(companionManager: CompanionManager, checkForUpdates: @escaping () -> Void) {
        self.companionManager = companionManager
        self.notchPanelState = NotchPanelState(checkForUpdates: checkForUpdates)
    }

    func show() {
        let notchFloatingPanel = NotchFloatingPanel(
            contentRect: .zero,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        notchFloatingPanel.isFloatingPanel = true
        // Above the menu bar, so the tab can sit in the notch.
        notchFloatingPanel.level = NSWindow.Level(rawValue: NSWindow.Level.mainMenu.rawValue + 1)
        notchFloatingPanel.backgroundColor = .clear
        notchFloatingPanel.isOpaque = false
        notchFloatingPanel.hasShadow = false
        notchFloatingPanel.hidesOnDeactivate = false
        notchFloatingPanel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        notchFloatingPanel.contentView = NSHostingView(
            rootView: NotchPanelRootView(
                companionManager: companionManager,
                systemWideDictationManager: companionManager.systemWideDictationManager,
                notchPanelState: notchPanelState
            )
        )
        self.notchFloatingPanel = notchFloatingPanel
        applyPanelFrame()
        notchFloatingPanel.orderFrontRegardless()

        // Hover is checked by polling the mouse: tracking areas don't fire reliably for a
        // non-activating panel while another app is active.
        mouseLocationPollingTimer = Timer.scheduledTimer(withTimeInterval: 0.12, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.updateExpansionForMouseLocation() }
        }
        showNextStepsPanelWhenSuggestionsArrive()

        screenParametersObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.applyPanelFrame() }
        }
    }

    // MARK: Next steps

    private static let nextStepsPanelSize = NSSize(width: 720, height: 44)

    private func showNextStepsPanelWhenSuggestionsArrive() {
        let nextStepsPanel = NSPanel(
            contentRect: NSRect(origin: .zero, size: Self.nextStepsPanelSize),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        nextStepsPanel.isFloatingPanel = true
        nextStepsPanel.level = NSWindow.Level(rawValue: NSWindow.Level.mainMenu.rawValue + 1)
        nextStepsPanel.backgroundColor = .clear
        nextStepsPanel.isOpaque = false
        nextStepsPanel.hasShadow = false
        nextStepsPanel.hidesOnDeactivate = false
        nextStepsPanel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        nextStepsPanel.contentView = NSHostingView(rootView: NextStepPillsView(companionManager: companionManager))
        self.nextStepsPanel = nextStepsPanel

        nextStepsCancellable = companionManager.$suggestedNextSteps
            .receive(on: DispatchQueue.main)
            .sink { [weak self] suggestedNextSteps in
                MainActor.assumeIsolated { self?.updateNextStepsPanel(isShowingSuggestions: !suggestedNextSteps.isEmpty) }
            }
    }

    private func updateNextStepsPanel(isShowingSuggestions: Bool) {
        guard let nextStepsPanel, let notchScreen else { return }
        guard isShowingSuggestions && !notchPanelState.isExpanded else {
            nextStepsPanel.orderOut(nil)
            return
        }
        let menuBarHeight = max(notchScreen.frame.maxY - notchScreen.visibleFrame.maxY, 24)
        nextStepsPanel.setFrame(NSRect(
            x: notchScreen.frame.midX - Self.nextStepsPanelSize.width / 2,
            y: notchScreen.frame.maxY - menuBarHeight - Self.nextStepsPanelSize.height - 6,
            width: Self.nextStepsPanelSize.width,
            height: Self.nextStepsPanelSize.height
        ), display: true)
        nextStepsPanel.orderFrontRegardless()
    }

    /// The main screen is the one with the menu bar: the user's own screen.
    private var notchScreen: NSScreen? {
        NSScreen.screens.first
    }

    /// Exactly the notch (the gap between the menu bar areas either side of it), so the
    /// tab never covers menu titles. Macs without a notch get a narrow tab mid menu bar.
    private func collapsedTabSize(on screen: NSScreen) -> NSSize {
        let menuBarHeight = max(screen.frame.maxY - screen.visibleFrame.maxY, 24)
        if let leftOfNotchArea = screen.auxiliaryTopLeftArea, let rightOfNotchArea = screen.auxiliaryTopRightArea {
            let notchWidth = rightOfNotchArea.minX - leftOfNotchArea.maxX
            return NSSize(width: notchWidth, height: menuBarHeight)
        }
        return NSSize(width: 100, height: menuBarHeight)
    }

    private func panelFrame(isExpanded: Bool) -> NSRect {
        guard let notchScreen else { return .zero }
        let panelSize = isExpanded ? Self.expandedPanelSize : collapsedTabSize(on: notchScreen)
        return NSRect(
            x: notchScreen.frame.midX - panelSize.width / 2,
            y: notchScreen.frame.maxY - panelSize.height,
            width: panelSize.width,
            height: panelSize.height
        )
    }

    private func applyPanelFrame() {
        guard let notchFloatingPanel, let notchScreen else { return }
        notchPanelState.collapsedTabSize = collapsedTabSize(on: notchScreen)
        notchFloatingPanel.setFrame(panelFrame(isExpanded: notchPanelState.isExpanded), display: true)
    }

    private func updateExpansionForMouseLocation() {
        guard let notchFloatingPanel else { return }
        let mouseLocation = NSEvent.mouseLocation

        if !notchPanelState.isExpanded {
            // Expand only after the pointer rests on the tab for a moment, so sweeping
            // across the menu bar to another menu doesn't pop the panel open.
            guard panelFrame(isExpanded: false).contains(mouseLocation) else {
                mouseEnteredCollapsedTabAt = nil
                return
            }
            if let mouseEnteredCollapsedTabAt {
                if Date().timeIntervalSince(mouseEnteredCollapsedTabAt) >= 0.18 {
                    self.mouseEnteredCollapsedTabAt = nil
                    setExpanded(true)
                }
            } else {
                mouseEnteredCollapsedTabAt = Date()
            }
            return
        }

        // Collapse once the mouse has been outside the panel for a moment, unless the
        // user is typing in the chat box.
        let isMouseInsideExpandedPanel = notchFloatingPanel.frame.insetBy(dx: -12, dy: -12).contains(mouseLocation)
        if isMouseInsideExpandedPanel || notchPanelState.isChatFieldFocused {
            mouseLeftExpandedPanelAt = nil
            return
        }
        if let mouseLeftExpandedPanelAt {
            if Date().timeIntervalSince(mouseLeftExpandedPanelAt) > 0.5 {
                setExpanded(false)
            }
        } else {
            mouseLeftExpandedPanelAt = Date()
        }
    }

    private func setExpanded(_ isExpanded: Bool) {
        guard let notchFloatingPanel else { return }
        mouseLeftExpandedPanelAt = nil
        notchPanelState.isExpanded = isExpanded
        updateNextStepsPanel(isShowingSuggestions: !companionManager.suggestedNextSteps.isEmpty)
        notchFloatingPanel.setFrame(panelFrame(isExpanded: isExpanded), display: true, animate: false)
        if isExpanded {
            notchPanelState.refreshFromProxy()
        } else {
            notchPanelState.isChatFieldFocused = false
            notchFloatingPanel.resignKey()
        }
    }
}

// MARK: - State

enum NotchPanelTab: String, CaseIterable {
    case chat = "Chat"
    case agents = "Agents"
    case apps = "Apps"
    case settings = "Settings"

    var symbolName: String {
        switch self {
        case .chat: return "bubble.left.and.bubble.right"
        case .agents: return "hand.raised"
        case .apps: return "square.grid.2x2"
        case .settings: return "gearshape"
        }
    }
}

struct ProxyRememberedExchange: Decodable, Hashable {
    let time: String
    let question: String
    let answer: String
}

struct ProxyAgentStatus: Decodable {
    struct RunningTask: Decodable { let taskText: String; let startedAt: String }
    struct RecentResult: Decodable, Hashable { let taskText: String; let resultText: String; let finishedAt: String }
    let enabled: Bool
    let runningTask: RunningTask?
    let queuedTasks: [String]
    let pendingConfirmationQuestion: String
    let recentResults: [RecentResult]
}

struct ProxyConnectorList: Decodable {
    struct ConnectedService: Decodable, Hashable { let id: String; let name: String; let status: String }
    let services: [ConnectedService]
    let builtInApps: [String]
}

@MainActor
final class NotchPanelState: ObservableObject {
    @Published var isExpanded = false
    @Published var selectedTab: NotchPanelTab = .chat
    @Published var isChatFieldFocused = false
    @Published var collapsedTabSize = NSSize(width: 180, height: 32)

    @Published var rememberedExchanges: [ProxyRememberedExchange] = []
    @Published var agentStatus: ProxyAgentStatus?
    @Published var connectorList: ProxyConnectorList?
    @Published var proxyUnreachableMessage: String?
    @Published var serviceIdentifiersBeingChanged: Set<String> = []

    let checkForUpdates: () -> Void
    private static let proxyBaseURL = AppBundleConfiguration.proxyBaseURL
    private var agentStatusPollingTimer: Timer?

    init(checkForUpdates: @escaping () -> Void) {
        self.checkForUpdates = checkForUpdates
        // Light polling of the agent status so the collapsed tab can show a "working" dot.
        agentStatusPollingTimer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let notchPanelState = self else { return }
                Task { await notchPanelState.loadAgentStatus() }
            }
        }
    }

    func refreshFromProxy() {
        Task {
            await loadAgentStatus()
            await loadRememberedExchanges()
            await loadConnectorList()
        }
    }

    private func fetchFromProxy<DecodedResponse: Decodable>(_ routePath: String, as responseType: DecodedResponse.Type) async -> DecodedResponse? {
        do {
            let (responseData, _) = try await URLSession.shared.data(from: Self.proxyBaseURL.appendingPathComponent(routePath))
            proxyUnreachableMessage = nil
            return try JSONDecoder().decode(responseType, from: responseData)
        } catch {
            proxyUnreachableMessage = "Can't reach the Mybro proxy. Start it with: node local-proxy/server.mjs"
            return nil
        }
    }

    private func postToProxy(_ routePath: String, jsonBody: [String: String] = [:]) async {
        var proxyRequest = URLRequest(url: Self.proxyBaseURL.appendingPathComponent(routePath))
        proxyRequest.httpMethod = "POST"
        proxyRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
        proxyRequest.httpBody = try? JSONSerialization.data(withJSONObject: jsonBody)
        _ = try? await URLSession.shared.data(for: proxyRequest)
    }

    func loadAgentStatus() async {
        if let latestAgentStatus = await fetchFromProxy("agent/status", as: ProxyAgentStatus.self) {
            agentStatus = latestAgentStatus
        }
    }

    func loadRememberedExchanges() async {
        struct HistoryResponse: Decodable { let exchanges: [ProxyRememberedExchange] }
        if let historyResponse = await fetchFromProxy("history", as: HistoryResponse.self) {
            rememberedExchanges = historyResponse.exchanges
        }
    }

    func loadConnectorList() async {
        if let latestConnectorList = await fetchFromProxy("connectors", as: ProxyConnectorList.self) {
            connectorList = latestConnectorList
        }
    }

    func stopAgentTask() {
        Task {
            await postToProxy("agent/stop")
            await loadAgentStatus()
        }
    }

    /// Connecting opens the service's sign-in page in the browser; signing in is the user's step.
    func connectService(_ serviceIdentifier: String) {
        serviceIdentifiersBeingChanged.insert(serviceIdentifier)
        Task {
            await postToProxy("connectors/connect", jsonBody: ["id": serviceIdentifier])
            await loadConnectorList()
            serviceIdentifiersBeingChanged.remove(serviceIdentifier)
        }
    }

    func disconnectService(_ serviceIdentifier: String) {
        serviceIdentifiersBeingChanged.insert(serviceIdentifier)
        Task {
            await postToProxy("connectors/disconnect", jsonBody: ["id": serviceIdentifier])
            await loadConnectorList()
            serviceIdentifiersBeingChanged.remove(serviceIdentifier)
        }
    }
}

// MARK: - Views

/// Black shape with rounded lower corners, so it reads as part of the notch.
private struct NotchShape: Shape {
    var bottomCornerRadius: CGFloat

    func path(in rect: CGRect) -> Path {
        var notchPath = Path()
        notchPath.move(to: CGPoint(x: rect.minX, y: rect.minY))
        notchPath.addLine(to: CGPoint(x: rect.maxX, y: rect.minY))
        notchPath.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY - bottomCornerRadius))
        notchPath.addQuadCurve(
            to: CGPoint(x: rect.maxX - bottomCornerRadius, y: rect.maxY),
            control: CGPoint(x: rect.maxX, y: rect.maxY)
        )
        notchPath.addLine(to: CGPoint(x: rect.minX + bottomCornerRadius, y: rect.maxY))
        notchPath.addQuadCurve(
            to: CGPoint(x: rect.minX, y: rect.maxY - bottomCornerRadius),
            control: CGPoint(x: rect.minX, y: rect.maxY)
        )
        notchPath.closeSubpath()
        return notchPath
    }
}

struct NotchPanelRootView: View {
    @ObservedObject var companionManager: CompanionManager
    @ObservedObject var systemWideDictationManager: SystemWideDictationManager
    @ObservedObject var notchPanelState: NotchPanelState

    var body: some View {
        ZStack(alignment: .top) {
            NotchShape(bottomCornerRadius: notchPanelState.isExpanded ? 22 : 10)
                .fill(Color.black)

            if notchPanelState.isExpanded {
                expandedPanelContent
            } else {
                collapsedTabContent
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: Collapsed

    private var isAgentWorking: Bool {
        notchPanelState.agentStatus?.runningTask != nil
    }

    /// Status dots for Macs without a notch (on a notched screen the tab is the notch
    /// itself, so they fall in the camera cut-out and the expanded panel shows status).
    private var collapsedTabContent: some View {
        HStack {
            Circle()
                .fill(voiceStateDotColor)
                .frame(width: 7, height: 7)
            Spacer()
            if systemWideDictationManager.isDictating {
                Image(systemName: "mic.fill")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundColor(.red)
            } else if isAgentWorking {
                ProgressView()
                    .controlSize(.mini)
                    .tint(.white)
            }
        }
        .padding(.horizontal, 12)
        .frame(height: notchPanelState.collapsedTabSize.height)
    }

    private var voiceStateDotColor: Color {
        switch companionManager.voiceState {
        case .idle: return DS.Colors.textTertiary
        case .listening: return .red
        case .processing: return .orange
        case .responding: return DS.Colors.accent
        }
    }

    // MARK: Expanded

    private var expandedPanelContent: some View {
        VStack(spacing: 10) {
            // Leaves the notch itself (and the menu bar strip) empty.
            Spacer().frame(height: notchPanelState.collapsedTabSize.height - 4)

            HStack(spacing: 4) {
                ForEach(NotchPanelTab.allCases, id: \.self) { notchPanelTab in
                    NotchTabButton(
                        notchPanelTab: notchPanelTab,
                        isSelected: notchPanelState.selectedTab == notchPanelTab,
                        showsActivityDot: notchPanelTab == .agents && isAgentWorking
                    ) {
                        notchPanelState.selectedTab = notchPanelTab
                    }
                }
                Spacer()
            }

            if let proxyUnreachableMessage = notchPanelState.proxyUnreachableMessage, notchPanelState.selectedTab != .settings {
                Text(proxyUnreachableMessage)
                    .font(.system(size: 11))
                    .foregroundColor(.orange)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }

            Group {
                switch notchPanelState.selectedTab {
                case .chat:
                    NotchChatTabView(companionManager: companionManager, notchPanelState: notchPanelState)
                case .agents:
                    NotchAgentsTabView(notchPanelState: notchPanelState)
                case .apps:
                    NotchAppsTabView(notchPanelState: notchPanelState)
                case .settings:
                    NotchSettingsTabView(companionManager: companionManager, notchPanelState: notchPanelState)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
        .padding(.horizontal, 18)
        .padding(.bottom, 14)
        .environment(\.colorScheme, .dark)
    }
}

private struct NotchTabButton: View {
    let notchPanelTab: NotchPanelTab
    let isSelected: Bool
    let showsActivityDot: Bool
    let selectTab: () -> Void
    @State private var isHovered = false

    var body: some View {
        Button(action: selectTab) {
            HStack(spacing: 5) {
                Image(systemName: notchPanelTab.symbolName)
                    .font(.system(size: 11, weight: .medium))
                Text(notchPanelTab.rawValue)
                    .font(.system(size: 12, weight: .medium))
                if showsActivityDot {
                    Circle().fill(DS.Colors.accent).frame(width: 5, height: 5)
                }
            }
            .foregroundColor(isSelected ? DS.Colors.textPrimary : DS.Colors.textSecondary)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(
                Capsule().fill(Color.white.opacity(isSelected ? 0.14 : (isHovered ? 0.07 : 0)))
            )
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
        .pointerCursor()
    }
}

/// Small text button used across the tabs.
private struct NotchActionButton: View {
    let title: String
    var isProminent = false
    let performAction: () -> Void
    @State private var isHovered = false

    var body: some View {
        Button(action: performAction) {
            Text(title)
                .font(.system(size: 11, weight: .semibold))
                .foregroundColor(isProminent ? .white : DS.Colors.textPrimary)
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
                .background(
                    Capsule().fill(isProminent
                        ? DS.Colors.accent.opacity(isHovered ? 1 : 0.85)
                        : Color.white.opacity(isHovered ? 0.16 : 0.1))
                )
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
        .pointerCursor()
    }
}

// MARK: Chat tab

private struct NotchChatTabView: View {
    @ObservedObject var companionManager: CompanionManager
    @ObservedObject var notchPanelState: NotchPanelState
    @State private var typedQuestionInput = ""
    @FocusState private var isChatFieldFocused: Bool

    var body: some View {
        VStack(spacing: 8) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    if notchPanelState.rememberedExchanges.isEmpty {
                        Text("Nothing yet. Hold ctrl + option and ask about your screen, or type below.")
                            .font(.system(size: 12))
                            .foregroundColor(DS.Colors.textTertiary)
                    }
                    ForEach(notchPanelState.rememberedExchanges, id: \.self) { rememberedExchange in
                        VStack(alignment: .leading, spacing: 3) {
                            Text(rememberedExchange.question)
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundColor(DS.Colors.textPrimary)
                            Text(rememberedExchange.answer)
                                .font(.system(size: 12))
                                .foregroundColor(DS.Colors.textSecondary)
                        }
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            }

            VisualExplanationActions(companionManager: companionManager)

            HStack(spacing: 8) {
                TextField("Ask Mybro about your screen, or tell it to do something…", text: $typedQuestionInput)
                    .textFieldStyle(.plain)
                    .font(.system(size: 13))
                    .foregroundColor(DS.Colors.textPrimary)
                    .focused($isChatFieldFocused)
                    .onSubmit(submitTypedQuestion)
                Button(action: submitTypedQuestion) {
                    Image(systemName: "arrow.up.circle.fill")
                        .font(.system(size: 18, weight: .semibold))
                        .foregroundColor(typedQuestionInput.trimmingCharacters(in: .whitespaces).isEmpty ? DS.Colors.textTertiary : DS.Colors.accent)
                }
                .buttonStyle(.plain)
                .disabled(typedQuestionInput.trimmingCharacters(in: .whitespaces).isEmpty)
                .pointerCursor()
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.white.opacity(0.08)))
            .onChange(of: isChatFieldFocused) { newFocusValue in
                notchPanelState.isChatFieldFocused = newFocusValue
            }
        }
    }

    private func submitTypedQuestion() {
        let typedQuestion = typedQuestionInput
        guard !typedQuestion.trimmingCharacters(in: .whitespaces).isEmpty else { return }
        typedQuestionInput = ""
        isChatFieldFocused = false
        companionManager.submitTypedQuestion(typedQuestion)
        // The answer lands in the proxy's memory once it has finished streaming.
        let notchPanelStateToRefresh = notchPanelState
        Task {
            try? await Task.sleep(nanoseconds: 8_000_000_000)
            await notchPanelStateToRefresh.loadRememberedExchanges()
        }
    }
}

// MARK: Agents tab

private struct NotchAgentsTabView: View {
    @ObservedObject var notchPanelState: NotchPanelState

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if let agentStatus = notchPanelState.agentStatus {
                    if !agentStatus.enabled {
                        sectionNote("Agent mode is off (CLICKY_AGENT=off in the proxy).")
                    }

                    if let runningTask = agentStatus.runningTask {
                        HStack(alignment: .top, spacing: 10) {
                            ProgressView().controlSize(.small)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Working on the second screen")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundColor(DS.Colors.textTertiary)
                                Text(runningTask.taskText)
                                    .font(.system(size: 12))
                                    .foregroundColor(DS.Colors.textPrimary)
                            }
                            Spacer()
                            NotchActionButton(title: "Stop", performAction: notchPanelState.stopAgentTask)
                        }
                    } else {
                        sectionNote("Nothing running. Ask Mybro to do something, by voice or in Chat.")
                    }

                    if !agentStatus.pendingConfirmationQuestion.isEmpty {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Waiting for your answer")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundColor(.orange)
                            Text(agentStatus.pendingConfirmationQuestion)
                                .font(.system(size: 12))
                                .foregroundColor(DS.Colors.textPrimary)
                            Text("Answer by voice or in Chat (yes / no).")
                                .font(.system(size: 11))
                                .foregroundColor(DS.Colors.textTertiary)
                        }
                    }

                    if !agentStatus.queuedTasks.isEmpty {
                        sectionTitle("Up next")
                        ForEach(agentStatus.queuedTasks, id: \.self) { queuedTask in
                            Text("• \(queuedTask)")
                                .font(.system(size: 12))
                                .foregroundColor(DS.Colors.textSecondary)
                        }
                    }

                    if !agentStatus.recentResults.isEmpty {
                        sectionTitle("Done recently")
                        ForEach(agentStatus.recentResults, id: \.self) { recentResult in
                            VStack(alignment: .leading, spacing: 2) {
                                Text(recentResult.taskText)
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundColor(DS.Colors.textPrimary)
                                Text(recentResult.resultText)
                                    .font(.system(size: 12))
                                    .foregroundColor(DS.Colors.textSecondary)
                            }
                            .textSelection(.enabled)
                        }
                    }
                } else {
                    sectionNote("Loading…")
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func sectionTitle(_ titleText: String) -> some View {
        Text(titleText)
            .font(.system(size: 11, weight: .semibold))
            .foregroundColor(DS.Colors.textTertiary)
            .padding(.top, 4)
    }

    private func sectionNote(_ noteText: String) -> some View {
        Text(noteText)
            .font(.system(size: 12))
            .foregroundColor(DS.Colors.textTertiary)
    }
}

// MARK: Apps tab

private struct NotchAppsTabView: View {
    @ObservedObject var notchPanelState: NotchPanelState

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                Text("Mybro's helper can use these. Connecting opens the service's sign-in page in your browser. Sending, posting or deleting through them always asks you first.")
                    .font(.system(size: 11))
                    .foregroundColor(DS.Colors.textTertiary)

                if let connectorList = notchPanelState.connectorList {
                    LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 8) {
                        ForEach(connectorList.services, id: \.self) { connectedService in
                            connectedServiceRow(connectedService)
                        }
                    }

                    Text("Built in, no sign-in needed")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundColor(DS.Colors.textTertiary)
                        .padding(.top, 4)
                    Text(connectorList.builtInApps.joined(separator: " · "))
                        .font(.system(size: 12))
                        .foregroundColor(DS.Colors.textSecondary)
                } else {
                    Text("Loading…")
                        .font(.system(size: 12))
                        .foregroundColor(DS.Colors.textTertiary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func connectedServiceRow(_ connectedService: ProxyConnectorList.ConnectedService) -> some View {
        let isBeingChanged = notchPanelState.serviceIdentifiersBeingChanged.contains(connectedService.id)
        let isConnected = connectedService.status != "not connected"
        return HStack(spacing: 6) {
            Circle()
                .fill(connectedService.status == "connected" ? Color.green : (isConnected ? Color.orange : DS.Colors.textTertiary))
                .frame(width: 6, height: 6)
            VStack(alignment: .leading, spacing: 0) {
                Text(connectedService.name)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundColor(DS.Colors.textPrimary)
                if isConnected && connectedService.status != "connected" {
                    Text(connectedService.status)
                        .font(.system(size: 10))
                        .foregroundColor(.orange)
                }
            }
            Spacer()
            if isBeingChanged {
                ProgressView().controlSize(.mini)
            } else if isConnected {
                if connectedService.status != "connected" {
                    NotchActionButton(title: "Sign in", isProminent: true) {
                        notchPanelState.connectService(connectedService.id)
                    }
                }
                NotchActionButton(title: "Remove") {
                    notchPanelState.disconnectService(connectedService.id)
                }
            } else {
                NotchActionButton(title: "Connect") {
                    notchPanelState.connectService(connectedService.id)
                }
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(Color.white.opacity(0.06)))
    }
}

// MARK: Settings tab

private struct NotchSettingsTabView: View {
    @ObservedObject var companionManager: CompanionManager
    @ObservedObject var notchPanelState: NotchPanelState

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                ClickyVoiceSettingsView(companionManager: companionManager)

                Toggle(isOn: Binding(
                    get: { companionManager.isClickyCursorEnabled },
                    set: { companionManager.setClickyCursorEnabled($0) }
                )) {
                    Text("Show Mybro")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundColor(DS.Colors.textSecondary)
                }
                .toggleStyle(.switch)
                .controlSize(.small)
                .pointerCursor()

                Toggle(isOn: Binding(
                    get: { companionManager.areCaptionsEnabled },
                    set: { companionManager.setCaptionsEnabled($0) }
                )) {
                    Text("Captions while Mybro talks")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundColor(DS.Colors.textSecondary)
                }
                .toggleStyle(.switch)
                .controlSize(.small)
                .pointerCursor()

                VStack(alignment: .leading, spacing: 4) {
                    shortcutRow(keys: BuddyPushToTalkShortcut.pushToTalkDisplayText, meaning: "talk to Mybro about your screen")
                    shortcutRow(keys: SystemWideDictationManager.dictationShortcutDisplayText, meaning: "type by voice into any app (stays on this Mac, never sent to the AI)")
                }

                HStack(spacing: 8) {
                    NotchActionButton(title: "Check for updates", performAction: notchPanelState.checkForUpdates)
                    NotchActionButton(title: "Quit Mybro") {
                        NSApp.terminate(nil)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func shortcutRow(keys: String, meaning: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(keys)
                .font(.system(size: 11, weight: .semibold).monospaced())
                .foregroundColor(DS.Colors.textPrimary)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(RoundedRectangle(cornerRadius: 4).fill(Color.white.opacity(0.1)))
            Text(meaning)
                .font(.system(size: 12))
                .foregroundColor(DS.Colors.textSecondary)
        }
    }
}

// MARK: - Next-step pills

/// Follow-ups from the last answer. Clicking one asks it, exactly as if typed.
struct NextStepPillsView: View {
    @ObservedObject var companionManager: CompanionManager

    var body: some View {
        HStack(spacing: 8) {
            Spacer(minLength: 0)
            ForEach(companionManager.suggestedNextSteps, id: \.self) { suggestedNextStep in
                NextStepPillButton(title: suggestedNextStep) {
                    companionManager.submitTypedQuestion(suggestedNextStep)
                }
            }
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

private struct NextStepPillButton: View {
    let title: String
    let askSuggestedQuestion: () -> Void
    @State private var isHovered = false

    init(title: String, askSuggestedQuestion: @escaping () -> Void) {
        self.title = title
        self.askSuggestedQuestion = askSuggestedQuestion
    }

    var body: some View {
        Button(action: askSuggestedQuestion) {
            HStack(spacing: 6) {
                Image(systemName: "arrow.turn.down.right")
                    .font(.system(size: 10, weight: .semibold))
                Text(title)
                    .font(.system(size: 13, weight: .medium))
                    .lineLimit(1)
            }
            .foregroundColor(.white)
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(
                Capsule().fill(Color.black.opacity(isHovered ? 0.95 : 0.82))
            )
            .overlay(
                Capsule().stroke(Color.white.opacity(isHovered ? 0.35 : 0.15), lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
        .pointerCursor()
    }
}
