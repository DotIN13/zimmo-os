// Loads probe.html in the system's own web view (WKWebView, the one Tauri uses on a Mac) and prints
// what it answers.   swift trials/webview/probe.swift
import AppKit
import WebKit

final class Probe: NSObject, WKNavigationDelegate {
	let view: WKWebView
	var tries = 0

	override init() {
		view = WKWebView(frame: NSRect(x: 0, y: 0, width: 800, height: 600), configuration: WKWebViewConfiguration())
		super.init()
		view.navigationDelegate = self
		// a page address (as Tauri serves the shell), or a file
		let arg = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "trials/webview/probe.html"
		if arg.hasPrefix("http"), let url = URL(string: arg) {
			view.load(URLRequest(url: url))
		} else {
			let page = URL(fileURLWithPath: arg)
			view.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
		}
	}

	func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { poll() }

	func poll() {
		view.evaluateJavaScript("window.RESULT ? JSON.stringify(window.RESULT) : null") { value, _ in
			if let text = value as? String {
				print(text)
				exit(0)
			}
			self.tries += 1
			if self.tries > 60 {
				print("{\"error\":\"the page never answered\"}")
				exit(1)
			}
			DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { self.poll() }
		}
	}
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let probe = Probe()
app.run()
