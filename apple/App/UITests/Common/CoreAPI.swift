import Foundation
import XCTest

/// Direct calls to the fixture's Core from a UI test (setting up Bots and the like). Synthetic values only.
extension UITestFixture {
    @discardableResult
    func api(_ method: String, _ path: String, _ body: [String: Any]? = nil) throws -> [String: Any] {
        var req = URLRequest(url: URL(string: base + path)!)
        req.httpMethod = method
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        if let body {
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let done = XCTestExpectation(description: path)
        var out: [String: Any] = [:]
        var failure: Error?
        URLSession(configuration: .ephemeral).dataTask(with: req) { d, r, e in
            if let e { failure = e } else if let code = (r as? HTTPURLResponse)?.statusCode, code >= 400 {
                failure = NSError(domain: "core", code: code, userInfo: [NSLocalizedDescriptionKey: String(decoding: d ?? Data(), as: UTF8.self)])
            } else if let d, let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any] { out = o }
            done.fulfill()
        }.resume()
        _ = XCTWaiter().wait(for: [done], timeout: 20)
        if let failure { throw failure }
        return out
    }
}
