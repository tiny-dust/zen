import AVFoundation
import Speech

// 同一段语音的临时结果可以被修订。若停顿后识别器只返回新的时间段，保留之前的段落。
struct DictationTranscript {
    private var phrases: [(text: String, start: TimeInterval, end: TimeInterval)] = []

    mutating func update(_ text: String, start: TimeInterval?, end: TimeInterval?) -> String {
        let speech = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !speech.isEmpty {
            if let start, let end, end > start {
                // 从头返回整段时也会覆盖早期草稿。小幅时间漂移仍属于同一段。
                while let previous = phrases.last, start < previous.end + 0.25 {
                    phrases.removeLast()
                }
                phrases.append((speech, start, end))
            } else if let last = phrases.last {
                // 部分系统在临时结果中不提供有效时间。此时只修订末段。
                phrases[phrases.count - 1] = (speech, last.start, last.end)
            } else {
                phrases.append((speech, 0, .infinity))
            }
        }
        return phrases.reduce(into: "") { output, phrase in
            if let left = output.last, let right = phrase.text.first, right.isASCII,
               left.isASCII && !right.isPunctuation { output.append(" ") }
            output.append(phrase.text)
        }
    }
}

// 单次录音使用独立目录。目录消失表示取消（含窗口销毁），stop 表示确认转写。
let args = CommandLine.arguments
guard args.count >= 2 else { exit(64) }
let dir = args[1]
@Sendable func checkOwner() {
    guard FileManager.default.fileExists(atPath: dir) else { exit(0) }
}
@Sendable func write(_ text: String, _ name: String) {
    do {
        try text.write(toFile: dir + "/" + name, atomically: true, encoding: .utf8)
    } catch {
        exit(1)
    }
}
func fail(_ message: String) -> Never {
    write(message, "error")
    exit(1)
}

checkOwner()
let engine = AVAudioEngine()
let request = SFSpeechAudioBufferRecognitionRequest()
var task: SFSpeechRecognitionTask?
var recognizer: SFSpeechRecognizer?
var transcript = ""
var dictation = DictationTranscript()
var started: Date?
var finishing = false
var peak: Float = 0

func complete() -> Never {
    write(transcript, "result")
    exit(0)
}

func begin() {
    checkOwner()
    if args.count >= 3 {
        recognizer = SFSpeechRecognizer(locale: Locale(identifier: args[2]))
    }
    if recognizer == nil { recognizer = SFSpeechRecognizer() }
    guard let recognizer = recognizer, recognizer.supportsOnDeviceRecognition else {
        fail("LOCAL_LANGUAGE")
    }
    request.requiresOnDeviceRecognition = true
    request.shouldReportPartialResults = true
    request.taskHint = .dictation
    request.contextualStrings = ["Vela", "Codex", "MCP", "Agent", "Git", "GitHub", "API",
                                 "TypeScript", "JavaScript", "Vue", "React", "Electron", "Node.js",
                                 "Python", "Docker", "SQL", "JSON", "SDK", "CLI", "UI", "UX"]
    if recognizer.locale.identifier.hasPrefix("zh") {
        request.contextualStrings += ["工作区", "工作树", "分支", "仓库", "终端", "提示词", "子任务",
                                      "圆桌会议", "前端", "后端", "联调", "重构", "回归测试"]
    }
    if let workspace = try? String(contentsOfFile: dir + "/workspace", encoding: .utf8),
       !request.contextualStrings.contains(workspace) {
        request.contextualStrings.append(workspace)
    }
    if #available(macOS 13.0, *) { request.addsPunctuation = true }

    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.channelCount > 0, format.sampleRate > 0 else { fail("NO_INPUT") }
    input.installTap(onBus: 0, bufferSize: 2048, format: format) { buffer, _ in
        request.append(buffer)
        guard let samples = buffer.floatChannelData?[0] else { return }
        var value: Float = 0
        for i in stride(from: 0, to: Int(buffer.frameLength), by: 8) {
            value = max(value, abs(samples[i]))
        }
        let amplitude = min(1, sqrt(value))
        DispatchQueue.main.async { peak = max(peak, amplitude) }
    }
    recognizer.queue = OperationQueue.main
    task = recognizer.recognitionTask(with: request) { result, error in
        if let result = result {
            let best = result.bestTranscription
            let text = dictation.update(best.formattedString, start: best.segments.first?.timestamp,
                                        end: best.segments.last.map { $0.timestamp + $0.duration })
            if !text.isEmpty && text != transcript {
                transcript = text
                write(text, "partial")
            }
            if result.isFinal { complete() }
        }
        if let error = error as NSError? {
            if !transcript.isEmpty || error.code == 1110 { complete() }
            fail("RECOGNITION")
        }
    }
    engine.prepare()
    do { try engine.start() } catch { fail("NO_INPUT") }
    started = Date()
    write("0", "ready")
}

// 主线程持续处理授权、识别回调和取消。收到 stop 后先断开麦克风，再等 final。
let timer = DispatchSource.makeTimerSource(queue: .main)
timer.schedule(deadline: .now(), repeating: .milliseconds(100))
timer.setEventHandler {
    checkOwner()
    guard let start = started, !finishing else { return }
    if Date().timeIntervalSince(start) >= 300 || FileManager.default.fileExists(atPath: dir + "/stop") {
        finishing = true
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        request.endAudio()
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { complete() }
    } else {
        write(String(peak), "ready")
        peak = 0
    }
}
timer.resume()

SFSpeechRecognizer.requestAuthorization { status in
    DispatchQueue.main.async {
        checkOwner()
        guard status == .authorized else { fail("SPEECH_DENIED") }
        AVCaptureDevice.requestAccess(for: .audio) { granted in
            DispatchQueue.main.async {
                guard granted else { fail("MIC_DENIED") }
                begin()
            }
        }
    }
}
RunLoop.main.run()
