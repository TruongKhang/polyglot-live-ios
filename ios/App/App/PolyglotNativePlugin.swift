import Foundation
import Capacitor
import AVFoundation
import Security
import UIKit
import AuthenticationServices

@objc(PolyglotNativePlugin)
public class PolyglotNativePlugin: CAPPlugin, CAPBridgedPlugin, URLSessionWebSocketDelegate, ASWebAuthenticationPresentationContextProviding {
    public let identifier = "PolyglotNativePlugin"
    public let jsName = "PolyglotNative"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getAudioSessionInfo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "configureAudioSession", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveSecret", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "loadSecret", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "deleteSecret", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "wsConnect", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "wsSend", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "wsClose", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openExternal", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setIdleTimerDisabled", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startOAuthSession", returnType: CAPPluginReturnPromise)
    ]

    private var activeAuthSession: ASWebAuthenticationSession?

    private let wsQueue = DispatchQueue(label: "com.polyglotlive.ios.ws")
    private var wsTasks: [String: URLSessionWebSocketTask] = [:]
    private var wsTaskIds: [Int: String] = [:]
    private var wsClosedIds: Set<String> = []
    private lazy var wsSession: URLSession = {
        let config = URLSessionConfiguration.default
        config.waitsForConnectivity = false
        return URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }()

    override public func load() {
        super.load()
        let center = NotificationCenter.default
        center.addObserver(
            self,
            selector: #selector(handleAudioInterruption(_:)),
            name: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance()
        )
        center.addObserver(
            self,
            selector: #selector(handleAudioRouteChange(_:)),
            name: AVAudioSession.routeChangeNotification,
            object: AVAudioSession.sharedInstance()
        )
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
        wsSession.invalidateAndCancel()
    }

    // MARK: - Audio Session

    @objc func getAudioSessionInfo(_ call: CAPPluginCall) {
        let session = AVAudioSession.sharedInstance()
        let inputs = (session.availableInputs ?? []).map { input -> [String: Any] in
            [
                "uid": input.uid,
                "portName": input.portName,
                "portType": input.portType.rawValue
            ]
        }
        let routeInputs = session.currentRoute.inputs.map {
            ["uid": $0.uid, "portName": $0.portName, "portType": $0.portType.rawValue]
        }
        let routeOutputs = session.currentRoute.outputs.map {
            ["uid": $0.uid, "portName": $0.portName, "portType": $0.portType.rawValue]
        }
        call.resolve([
            "category": session.category.rawValue,
            "mode": session.mode.rawValue,
            "sampleRate": session.sampleRate,
            "availableInputs": inputs,
            "currentRoute": [
                "inputs": routeInputs,
                "outputs": routeOutputs
            ]
        ])
    }

    @objc func configureAudioSession(_ call: CAPPluginCall) {
        let noiseMode = call.getString("noiseMode") ?? "voice-focus"
        let isFarField = noiseMode == "far-field"
        let session = AVAudioSession.sharedInstance()
        do {
            if isFarField {
                try session.setCategory(
                    .playAndRecord,
                    mode: .videoRecording,
                    options: [.defaultToSpeaker, .allowBluetooth, .mixWithOthers]
                )
            } else {
                try session.setCategory(
                    .playAndRecord,
                    mode: .measurement,
                    options: [.defaultToSpeaker, .allowBluetooth, .mixWithOthers]
                )
            }
            try? session.setPreferredSampleRate(16000.0)
            try? session.setPreferredIOBufferDuration(0.02)
            try session.setActive(true)

            var selectedPolarPattern = ""
            if isFarField {
                if let builtInMic = (session.availableInputs ?? []).first(where: { $0.portType == .builtInMic }),
                   let dataSources = builtInMic.dataSources {
                    if let omniSource = dataSources.first(where: {
                        $0.supportedPolarPatterns?.contains(.omnidirectional) == true
                    }) {
                        try? omniSource.setPreferredPolarPattern(.omnidirectional)
                        try? builtInMic.setPreferredDataSource(omniSource)
                        selectedPolarPattern = AVAudioSession.PolarPattern.omnidirectional.rawValue
                    }
                }
                if session.isInputGainSettable {
                    try? session.setInputGain(1.0)
                }
            }

            call.resolve([
                "ok": true,
                "noiseMode": noiseMode,
                "sampleRate": session.sampleRate,
                "category": session.category.rawValue,
                "mode": session.mode.rawValue,
                "inputGain": session.inputGain,
                "polarPattern": selectedPolarPattern
            ])
        } catch {
            call.reject("Failed to configure AVAudioSession: \(error.localizedDescription)", nil, error)
        }
    }

    @objc private func handleAudioInterruption(_ notification: Notification) {
        guard let userInfo = notification.userInfo,
              let typeValue = userInfo[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: typeValue) else {
            return
        }
        switch type {
        case .began:
            notifyListeners("audioInterruption", data: [
                "type": "began",
                "shouldResume": false
            ])
        case .ended:
            var shouldResume = false
            if let optionsValue = userInfo[AVAudioSessionInterruptionOptionKey] as? UInt {
                let options = AVAudioSession.InterruptionOptions(rawValue: optionsValue)
                shouldResume = options.contains(.shouldResume)
            }
            notifyListeners("audioInterruption", data: [
                "type": "ended",
                "shouldResume": shouldResume
            ])
        @unknown default:
            break
        }
    }

    @objc private func handleAudioRouteChange(_ notification: Notification) {
        guard let userInfo = notification.userInfo,
              let reasonValue = userInfo[AVAudioSessionRouteChangeReasonKey] as? UInt,
              let reason = AVAudioSession.RouteChangeReason(rawValue: reasonValue) else {
            notifyListeners("audioRouteChange", data: ["reason": "unknown"])
            return
        }
        let reasonLabel: String
        switch reason {
        case .newDeviceAvailable:
            reasonLabel = "newDeviceAvailable"
        case .oldDeviceUnavailable:
            reasonLabel = "oldDeviceUnavailable"
        case .categoryChange:
            reasonLabel = "categoryChange"
        case .override:
            reasonLabel = "override"
        case .wakeFromSleep:
            reasonLabel = "wakeFromSleep"
        case .noSuitableRouteForCategory:
            reasonLabel = "noSuitableRouteForCategory"
        case .routeConfigurationChange:
            reasonLabel = "routeConfigurationChange"
        case .unknown:
            reasonLabel = "unknown"
        @unknown default:
            reasonLabel = "unknown"
        }
        notifyListeners("audioRouteChange", data: ["reason": reasonLabel])
    }

    // MARK: - Keychain Credential Storage

    @objc func saveSecret(_ call: CAPPluginCall) {
        let service = call.getString("service") ?? "com.polyglotlive.ios"
        let account = call.getString("account") ?? "api-keys"
        guard let value = call.getString("value"),
              let data = value.data(using: .utf8) else {
            call.reject("Missing secret value")
            return
        }

        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
        SecItemDelete(query as CFDictionary)

        var addQuery = query
        addQuery[kSecValueData as String] = data
        addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly

        let status = SecItemAdd(addQuery as CFDictionary, nil)
        if status == errSecSuccess {
            call.resolve(["ok": true])
        } else {
            call.reject("Keychain save failed (OSStatus \(status))")
        }
    }

    @objc func loadSecret(_ call: CAPPluginCall) {
        let service = call.getString("service") ?? "com.polyglotlive.ios"
        let account = call.getString("account") ?? "api-keys"

        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]

        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound {
            call.resolve(["value": NSNull()])
            return
        }
        guard status == errSecSuccess,
              let data = item as? Data,
              let value = String(data: data, encoding: .utf8) else {
            call.reject("Keychain load failed (OSStatus \(status))")
            return
        }
        call.resolve(["value": value])
    }

    @objc func deleteSecret(_ call: CAPPluginCall) {
        let service = call.getString("service") ?? "com.polyglotlive.ios"
        let account = call.getString("account") ?? "api-keys"

        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]

        let status = SecItemDelete(query as CFDictionary)
        if status == errSecSuccess || status == errSecItemNotFound {
            call.resolve(["ok": true])
        } else {
            call.reject("Keychain delete failed (OSStatus \(status))")
        }
    }

    // MARK: - Native WebSocket Bridge

    @objc func wsConnect(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), !id.isEmpty else {
            call.reject("Missing WebSocket id")
            return
        }
        guard let urlString = call.getString("url"),
              let url = URL(string: urlString),
              let scheme = url.scheme?.lowercased(),
              scheme == "wss" || scheme == "ws" else {
            call.reject("Invalid WebSocket URL")
            return
        }

        var request = URLRequest(url: url)
        if let headers = call.getObject("headers") {
            for (key, val) in headers {
                if let strVal = val as? String {
                    request.setValue(strVal, forHTTPHeaderField: key)
                }
            }
        }
        if let protocols = call.getArray("protocols") as? [String], !protocols.isEmpty {
            request.setValue(protocols.joined(separator: ", "), forHTTPHeaderField: "Sec-WebSocket-Protocol")
        }

        let task = wsSession.webSocketTask(with: request)
        wsQueue.sync {
            if let existing = wsTasks.removeValue(forKey: id) {
                wsTaskIds.removeValue(forKey: existing.taskIdentifier)
                existing.cancel(with: .normalClosure, reason: nil)
            }
            wsClosedIds.remove(id)
            wsTasks[id] = task
            wsTaskIds[task.taskIdentifier] = id
        }
        task.resume()
        call.resolve(["id": id])
    }

    @objc func wsSend(_ call: CAPPluginCall) {
        guard let id = call.getString("id"),
              let data = call.getString("data") else {
            call.reject("Missing WebSocket id or data")
            return
        }
        let isBinary = call.getBool("isBinary") ?? false

        let task: URLSessionWebSocketTask? = wsQueue.sync { wsTasks[id] }
        guard let activeTask = task else {
            call.reject("WebSocket not connected")
            return
        }

        let message: URLSessionWebSocketTask.Message
        if isBinary {
            guard let raw = Data(base64Encoded: data) else {
                call.reject("Invalid base64 binary payload")
                return
            }
            message = .data(raw)
        } else {
            message = .string(data)
        }

        activeTask.send(message) { error in
            if let error = error {
                call.reject("WebSocket send failed: \(error.localizedDescription)", nil, error)
            } else {
                call.resolve(["ok": true])
            }
        }
    }

    @objc func wsClose(_ call: CAPPluginCall) {
        guard let id = call.getString("id") else {
            call.reject("Missing WebSocket id")
            return
        }
        let codeValue = call.getInt("code") ?? URLSessionWebSocketTask.CloseCode.normalClosure.rawValue
        let closeCode = URLSessionWebSocketTask.CloseCode(rawValue: codeValue) ?? .normalClosure
        let reasonData = call.getString("reason")?.data(using: .utf8)

        let task: URLSessionWebSocketTask? = wsQueue.sync {
            wsTasks[id]
        }
        task?.cancel(with: closeCode, reason: reasonData)
        call.resolve(["ok": true])
    }

    private func receiveNextMessage(for id: String, task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            guard let self = self else { return }
            switch result {
            case .success(let message):
                switch message {
                case .string(let text):
                    self.notifyListeners("wsMessage", data: [
                        "id": id,
                        "data": text,
                        "isBinary": false
                    ])
                case .data(let bytes):
                    self.notifyListeners("wsMessage", data: [
                        "id": id,
                        "data": bytes.base64EncodedString(),
                        "isBinary": true
                    ])
                @unknown default:
                    break
                }
                self.receiveNextMessage(for: id, task: task)
            case .failure:
                // Error and close events are delivered via URLSessionWebSocketDelegate.
                break
            }
        }
    }

    public func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didOpenWithProtocol protocol: String?
    ) {
        let id: String? = wsQueue.sync { wsTaskIds[webSocketTask.taskIdentifier] }
        guard let socketId = id else { return }
        notifyListeners("wsOpen", data: ["id": socketId])
        receiveNextMessage(for: socketId, task: webSocketTask)
    }

    public func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
        reason: Data?
    ) {
        let socketId: String? = wsQueue.sync {
            guard let id = wsTaskIds.removeValue(forKey: webSocketTask.taskIdentifier) else {
                return nil
            }
            if wsTasks[id] === webSocketTask {
                wsTasks.removeValue(forKey: id)
            }
            if wsClosedIds.contains(id) {
                return nil
            }
            wsClosedIds.insert(id)
            return id
        }
        guard let id = socketId else { return }
        let reasonText = reason.flatMap { String(data: $0, encoding: .utf8) } ?? ""
        notifyListeners("wsClose", data: [
            "id": id,
            "code": closeCode.rawValue,
            "reason": reasonText
        ])
    }

    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didCompleteWithError error: Error?
    ) {
        let info: (id: String, shouldEmitClose: Bool)? = wsQueue.sync {
            guard let id = wsTaskIds.removeValue(forKey: task.taskIdentifier) else {
                return nil
            }
            if wsTasks[id] === task {
                wsTasks.removeValue(forKey: id)
            }
            let emitClose = !wsClosedIds.contains(id)
            if emitClose {
                wsClosedIds.insert(id)
            }
            return (id, emitClose)
        }
        guard let resolved = info else { return }

        if let error = error {
            let statusCode = (task.response as? HTTPURLResponse)?.statusCode ?? 0
            var payload: [String: Any] = [
                "id": resolved.id,
                "message": error.localizedDescription
            ]
            if statusCode > 0 {
                payload["statusCode"] = statusCode
            }
            notifyListeners("wsError", data: payload)
        }

        if resolved.shouldEmitClose {
            let closeCode = (task as? URLSessionWebSocketTask)?.closeCode.rawValue ?? 1006
            notifyListeners("wsClose", data: [
                "id": resolved.id,
                "code": closeCode,
                "reason": error?.localizedDescription ?? ""
            ])
        }
    }

    // MARK: - Share Sheet, External Links & Idle Timer

    @objc func shareFile(_ call: CAPPluginCall) {
        let rawName = call.getString("filename") ?? "transcript.txt"
        let baseName = URL(fileURLWithPath: rawName).lastPathComponent
        let safeFilename = (baseName.isEmpty || baseName == "." || baseName == "..") ? "transcript.txt" : baseName
        let content = call.getString("content") ?? ""
        let isBase64 = call.getBool("isBase64") ?? false

        let fileData: Data
        if isBase64 {
            guard let decoded = Data(base64Encoded: content) else {
                call.reject("Invalid base64 file content")
                return
            }
            fileData = decoded
        } else {
            fileData = Data(content.utf8)
        }

        let fileURL = FileManager.default.temporaryDirectory.appendingPathComponent(safeFilename)
        do {
            try fileData.write(to: fileURL, options: [.atomic])
        } catch {
            call.reject("Failed to prepare export file: \(error.localizedDescription)", nil, error)
            return
        }

        DispatchQueue.main.async { [weak self] in
            guard let viewController = self?.bridge?.viewController else {
                call.reject("View controller unavailable")
                return
            }
            let activityVC = UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
            if let popover = activityVC.popoverPresentationController {
                popover.sourceView = viewController.view
                popover.sourceRect = CGRect(
                    x: viewController.view.bounds.midX,
                    y: viewController.view.bounds.midY,
                    width: 1,
                    height: 1
                )
                popover.permittedArrowDirections = []
            }
            activityVC.completionWithItemsHandler = { _, completed, _, activityError in
                if let activityError = activityError {
                    call.reject("Share failed: \(activityError.localizedDescription)", nil, activityError)
                } else {
                    call.resolve(["ok": true, "completed": completed])
                }
            }
            viewController.present(activityVC, animated: true)
        }
    }

    @objc func openExternal(_ call: CAPPluginCall) {
        guard let urlString = call.getString("url"),
              let url = URL(string: urlString),
              url.scheme?.lowercased() == "https" else {
            call.reject("Only valid https:// URLs are allowed")
            return
        }
        DispatchQueue.main.async {
            UIApplication.shared.open(url, options: [:]) { success in
                if success {
                    call.resolve(["ok": true])
                } else {
                    call.reject("Unable to open URL")
                }
            }
        }
    }

    @objc func setIdleTimerDisabled(_ call: CAPPluginCall) {
        let disabled = call.getBool("disabled") ?? false
        DispatchQueue.main.async {
            UIApplication.shared.isIdleTimerDisabled = disabled
            call.resolve(["ok": true, "disabled": disabled])
        }
    }

    // MARK: - Google OAuth (ASWebAuthenticationSession)

    @objc func startOAuthSession(_ call: CAPPluginCall) {
        guard let urlString = call.getString("url"),
              urlString.hasPrefix("https://accounts.google.com/"),
              let authURL = URL(string: urlString) else {
            call.reject("Invalid Google OAuth URL")
            return
        }
        guard let callbackScheme = call.getString("callbackScheme"), !callbackScheme.isEmpty else {
            call.reject("Missing OAuth callback scheme")
            return
        }

        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.reject("Plugin unavailable")
                return
            }
            let session = ASWebAuthenticationSession(
                url: authURL,
                callbackURLScheme: callbackScheme
            ) { [weak self] callbackURL, error in
                self?.activeAuthSession = nil
                if let error = error {
                    call.reject("Google sign-in failed: \(error.localizedDescription)", nil, error)
                    return
                }
                guard let callbackURL = callbackURL else {
                    call.reject("Google sign-in did not return a callback URL")
                    return
                }
                call.resolve(["callbackUrl": callbackURL.absoluteString])
            }
            session.presentationContextProvider = self
            session.prefersEphemeralWebBrowserSession = false
            self.activeAuthSession = session
            if !session.start() {
                self.activeAuthSession = nil
                call.reject("Unable to start Google sign-in session")
            }
        }
    }

    public func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        if let window = bridge?.viewController?.view.window {
            return window
        }
        return UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap { $0.windows }
            .first { $0.isKeyWindow } ?? UIWindow()
    }
}
