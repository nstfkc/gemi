import Foundation

/// Supply the API base URL, including its /api prefix.
public struct GemiHTTPClient: Sendable {
  private let baseURL: URL
  private let session: URLSession

  private static let defaultSession: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    return URLSession(configuration: config)
  }()

  public init(baseURL: URL, session: URLSession? = nil) {
    self.baseURL = baseURL
    self.session = session ?? Self.defaultSession
  }

  /// A request without a body is sent with none, whatever the method.
  /// GET and HEAD cannot carry one, so passing a body throws before anything is sent.
  /// `search` is encoded as a flat object of strings, numbers and booleans; a nil is left out.
  public func send<Output: Decodable>(
    method: String, segments: [String], search: (any Encodable)? = nil, body: (any Encodable)? = nil,
    response: Output.Type
  ) async throws -> Output {
    guard body == nil || (method != "GET" && method != "HEAD") else {
      throw URLError(.dataLengthExceedsMaximum, userInfo: [NSLocalizedDescriptionKey: "\(method) must not have a body"])
    }
    var url = baseURL
    for segment in segments {
      guard !segment.isEmpty, segment != ".", segment != ".." else { throw URLError(.badURL) }
      url = url.appending(component: segment, directoryHint: .notDirectory)
    }
    if let search {
      let values = try JSONDecoder().decode([String: SearchValue?].self, from: JSONEncoder().encode(search))
      // Encoded here because URLComponents leaves "+" alone, and a server reads it as a space.
      let query = values.sorted { $0.key < $1.key }.compactMap { key, value in
        value.map { URLQueryItem(name: SearchValue.escape(key), value: SearchValue.escape($0.text)) }
      }
      if !query.isEmpty, var parts = URLComponents(url: url, resolvingAgainstBaseURL: true) {
        parts.percentEncodedQueryItems = (parts.percentEncodedQueryItems ?? []) + query
        url = parts.url ?? url
      }
    }
    var request = URLRequest(url: url)
    request.httpMethod = method
    if let body {
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = try JSONEncoder().encode(body)
    }
    let (data, reply) = try await session.data(for: request, delegate: NoRedirectDelegate())
    guard let http = reply as? HTTPURLResponse else { throw URLError(.badServerResponse) }
    if (200..<300).contains(http.statusCode) {
      return try JSONDecoder().decode(response, from: data)
    }
    throw GemiHTTPStatusError(httpStatus: http.statusCode, body: data)
  }

  /// For a route with typed errors: a refusal that decodes as one is thrown as `rejection`.
  public func send<Output: Decodable, Failure: Decodable & GemiHTTPRouteError>(
    method: String, segments: [String], search: (any Encodable)? = nil, body: (any Encodable)? = nil,
    response: Output.Type, rejection: Failure.Type
  ) async throws -> Output {
    do {
      return try await send(method: method, segments: segments, search: search, body: body, response: response)
    } catch let refusal as GemiHTTPStatusError {
      // HttpResponse.error wraps the fields in "error". The status is the response's own, so
      // a generated type, which accepts only its declared status, refuses any other.
      if let envelope = try? JSONSerialization.jsonObject(with: refusal.body) as? [String: Any],
         var fields = envelope["error"] as? [String: Any] {
        fields["status"] = refusal.httpStatus
        let payload = try JSONSerialization.data(withJSONObject: fields)
        if let typed = try? JSONDecoder().decode(rejection, from: payload) { throw typed }
      }
      throw refusal
    }
  }
}

/// One query value, written as the web client writes it: `1` rather than `1.0`.
private struct SearchValue: Decodable {
  let text: String

  init(from decoder: Decoder) throws {
    let container = try decoder.singleValueContainer()
    if let flag = try? container.decode(Bool.self) {
      text = String(flag)
    } else if let number = try? container.decode(Double.self) {
      text = number == number.rounded() && abs(number) < 1e15 ? String(Int64(number)) : String(number)
    } else {
      text = try container.decode(String.self)
    }
  }

  static func escape(_ text: String) -> String {
    text.addingPercentEncoding(withAllowedCharacters: unreserved)!
  }

  private static let unreserved = CharacterSet(
    charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
}

/// A refusal received from the server, including the errors declared by a route.
public protocol GemiHTTPError: Error {
  var httpStatus: Int { get }
}

/// A route's own error. Generated models keep their strongly typed `status` field;
/// `httpStatus` is the same status as an integer, named apart so neither overloads the other.
public protocol GemiHTTPRouteError: GemiHTTPError {}

/// A non-success response outside the route's declared error contract.
public struct GemiHTTPStatusError: GemiHTTPError {
  public let httpStatus: Int
  public let body: Data
}

/// Return the redirect to the caller, keeping the mutation at its original URL.
private final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
  func urlSession(
    _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}
