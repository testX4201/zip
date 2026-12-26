import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

private struct CompiledPrivacyRegex: @unchecked Sendable {
  let regex: NSRegularExpression
}

/// 100% local on-device Privacy Shield (~0 ms overhead on clean UI text):
/// - Zero-false-negative O(n) UTF-8 ASCII byte-signature prefilter (`mightContainSecret`)
/// - Single fused regex + Luhn 13–19 digit payment card validator with decimal/year/ID guards
/// - Sensitive password-manager app & banking/checkout/vault host detection
/// - Bounded AX `AXSecureTextField` discovery and opaque CGImage privacy masking
enum PrivacyShield {
  private struct ScanHint {
    let mayHavePattern: Bool
    let mayHaveCard: Bool
  }

  /// Password-manager and macOS authentication bundle IDs excluded from ScreenCaptureKit capture.
  static let sensitiveBundleIDs: Set<String> = [
    "com.apple.Passwords",
    "com.apple.keychainaccess",
    "com.apple.SecurityAgent",
    "com.apple.LocalAuthentication.UIAgent",
    "com.1password.1password",
    "com.1password.1password-setapp",
    "com.agilebits.onepassword7",
    "com.agilebits.onepassword-osx",
    "com.agilebits.onepassword4",
    "com.bitwarden.desktop",
    "org.keepassxc.keepassxc",
    "com.dashlane.Dashlane",
    "com.dashlane.dashlanephonefinal",
    "com.lastpass.LastPass",
    "com.lastpass.lpmacosx",
    "me.proton.pass.electron",
    "ch.protonmail.pass",
    "in.sinew.Enpass-Desktop",
    "in.sinew.Enpass",
    "com.nordpass.macos",
    "com.callpod.keeper.mac",
    "com.strongboxsafe.Strongbox",
    "com.hicknhacksoftware.MacPass",
    "com.outercorner.secrets",
    "com.siber.roboform",
  ]

  private static let sensitiveBundlePrefixes: [String] = [
    "com.apple.passwords",
    "com.apple.keychainaccess",
    "com.apple.securityagent",
    "com.apple.localauthentication.uiagent",
    "com.1password",
    "com.agilebits.onepassword",
    "com.bitwarden",
    "org.keepassxc",
    "com.dashlane",
    "com.lastpass",
    "me.proton.pass",
    "ch.protonmail.pass",
    "in.sinew.enpass",
    "com.nordpass",
    "com.callpod.keeper",
    "com.strongboxsafe",
    "com.hicknhacksoftware.macpass",
    "com.outercorner.secrets",
    "com.siber.roboform",
    "com.authy",
    "com.twilio.authy",
    "io.ente.auth",
  ]

  private static let sensitiveAppNames: [String] = [
    "1password",
    "1password7",
    "1password8",
    "onepassword",
    "bitwarden",
    "keepass",
    "keepass2",
    "keepassxc",
    "dashlane",
    "lastpass",
    "passwords",
    "apple passwords",
    "icloud passwords",
    "keychain access",
    "proton pass",
    "protonpass",
    "enpass",
    "nordpass",
    "roboform",
    "strongbox",
    "macpass",
    "keeper password manager",
  ]

  private static let sensitiveDomains: [String] = [
    // Password vaults
    "1password.com", "1password.ca", "1password.eu",
    "bitwarden.com", "bitwarden.eu",
    "lastpass.com", "dashlane.com",
    "keepersecurity.com", "keepersecurity.eu",
    "nordpass.com", "pass.proton.me", "roboform.com",
    "passwords.google.com", "vault.zoho.com",
    // Banking, brokerage & payments
    "chase.com", "bankofamerica.com", "wellsfargo.com",
    "citi.com", "citibank.com", "capitalone.com",
    "usbank.com", "pnc.com", "schwab.com",
    "fidelity.com", "vanguard.com", "americanexpress.com",
    "discover.com", "ally.com", "sofi.com", "chime.com",
    "usaa.com", "navyfederal.org", "truist.com", "tdbank.com",
    "citizensbank.com", "regions.com", "key.com", "53.com",
    "huntington.com", "synchrony.com", "mysynchrony.com", "marcus.com",
    "etrade.com", "robinhood.com", "merrilledge.com",
    "betterment.com", "wealthfront.com",
    "paypal.com", "venmo.com", "cash.app", "wise.com", "revolut.com", "monzo.com",
    "barclays.co.uk", "hsbc.com", "hsbc.co.uk", "lloydsbank.com", "lloydsbank.co.uk",
    "natwest.com", "santander.co.uk", "nationwide.co.uk", "halifax.co.uk",
    "starlingbank.com", "n26.com", "deutsche-bank.de", "ing.nl", "ing.de",
    "rbcroyalbank.com", "td.com", "scotiabank.com", "bmo.com", "cibc.com",
    "commbank.com.au", "westpac.com.au", "anz.com", "anz.com.au", "nab.com.au",
    "onlinesbi.sbi", "hdfcbank.com", "icicibank.com",
    "coinbase.com", "kraken.com", "binance.com", "crypto.com",
    // Dedicated payment checkout hosts
    "checkout.stripe.com", "pay.stripe.com", "billing.stripe.com",
    "checkout.shopify.com", "pay.google.com", "pay.paddle.com",
    "checkout.paddle.com", "checkout.square.site",
  ]

  private static let sensitiveSubdomainLabels: Set<String> = [
    "checkout", "vault", "onlinebanking", "ebanking", "netbanking", "mybank",
  ]

  private static let fusedSecretRegex: CompiledPrivacyRegex? = {
    let branches: [String] = [
      #"(?s:-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$))"#,
      #"(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis|amqp|https?)://[^:\s/@]+:[^@\s/]+@"#,
      #"sk-(?:ant-|proj-|live-|test-|or-v1-)[A-Za-z0-9_\-]{12,}"#,
      #"(?<![A-Za-z0-9])sk-[A-Za-z0-9_\-]{16,}"#,
      #"(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}"#,
      #"whsec_[A-Za-z0-9]{16,}"#,
      #"(?<![A-Za-z0-9])fw_[A-Za-z0-9_\-]{17,}"#,
      #"AIza[0-9A-Za-z\-_]{16,}"#,
      #"(?<![A-Za-z0-9])AQ\.[A-Za-z0-9_\-\.]{17,}"#,
      #"gh[pousr]_[A-Za-z0-9]{16,}"#,
      #"github_pat_[A-Za-z0-9_]{16,}"#,
      #"glpat-[A-Za-z0-9_\-]{16,}"#,
      #"hf_[A-Za-z0-9]{20,}"#,
      #"npm_[A-Za-z0-9]{20,}"#,
      #"pypi-[A-Za-z0-9_\-]{20,}"#,
      #"vck_[A-Za-z0-9_\-]{20,}"#,
      #"AWS_SECRET_ACCESS_KEY\s*[:=]\s*['"]?[A-Za-z0-9/+=]{32,}['"]?"#,
      #"(?:AKIA|ASIA)[0-9A-Z]{16}"#,
      #"xox[baprs]-[0-9A-Za-z\-]{12,}"#,
      #"gsk_[A-Za-z0-9]{20,}"#,
      #"xai-[A-Za-z0-9]{20,}"#,
      #"(?:Bearer|Basic)\s+[A-Za-z0-9\-_\.\+/=]{16,}"#,
      #"eyJ[A-Za-z0-9_\-]{6,}\.[A-Za-z0-9_\-]{6,}\.[A-Za-z0-9_\-]{6,}"#,
      #"\b\d{3}-\d{2}-\d{4}\b"#,
    ]
    let combined = "(?:" + branches.joined(separator: "|") + ")"
    return (try? NSRegularExpression(pattern: combined)).map(CompiledPrivacyRegex.init)
  }()

  @inline(__always)
  private static func matchesASCII(
    _ bytes: UnsafeBufferPointer<UInt8>, at offset: Int, _ lit: StaticString
  ) -> Bool {
    let patLen = lit.utf8CodeUnitCount
    guard offset + patLen <= bytes.count else { return false }
    return lit.withUTF8Buffer { pat in
      for j in 0..<patLen {
        if bytes[offset + j] != pat[j] { return false }
      }
      return true
    }
  }

  @inline(__always)
  private static func isASCIIWhitespace(_ b: UInt8) -> Bool {
    b == 0x20 || b == 0x09 || b == 0x0A || b == 0x0D || b == 0x0B || b == 0x0C
  }

  private static func scanBytes(_ bytes: UnsafeBufferPointer<UInt8>) -> ScanHint {
    let len = bytes.count
    // Shortest possible match is an SSN (11 chars: 123-45-6789).
    if len < 11 {
      return ScanHint(mayHavePattern: false, mayHaveCard: false)
    }

    var digitCount = 0
    var hasDash = false
    var hasScheme = false
    var hasAt = false
    var mayHavePattern = false

    var i = 0
    while i < len {
      let b = bytes[i]
      if b >= 48 && b <= 57 {  // '0'...'9'
        digitCount += 1
      } else if b == 45 {  // '-'
        hasDash = true
        if !mayHavePattern && matchesASCII(bytes, at: i, "-----BEGIN ") {
          mayHavePattern = true
        }
      } else if b == 64 {  // '@'
        hasAt = true
      } else if b == 58 {  // ':'
        if !hasScheme && matchesASCII(bytes, at: i, "://") {
          hasScheme = true
        }
      } else if !mayHavePattern {
        switch b {
        case 0x73:  // 's' -> sk-, sk_live_, sk_test_
          if matchesASCII(bytes, at: i, "sk-")
            || matchesASCII(bytes, at: i, "sk_live_")
            || matchesASCII(bytes, at: i, "sk_test_")
          {
            mayHavePattern = true
          }
        case 0x72:  // 'r' -> rk_live_, rk_test_
          if matchesASCII(bytes, at: i, "rk_live_") || matchesASCII(bytes, at: i, "rk_test_") {
            mayHavePattern = true
          }
        case 0x77:  // 'w' -> whsec_
          if matchesASCII(bytes, at: i, "whsec_") { mayHavePattern = true }
        case 0x66:  // 'f' -> fw_
          if matchesASCII(bytes, at: i, "fw_") { mayHavePattern = true }
        case 0x67:  // 'g' -> gh[pousr]_, github_pat_, glpat-, gsk_
          if i + 3 < len && bytes[i + 1] == 0x68 && bytes[i + 3] == 0x5F {
            let c2 = bytes[i + 2]
            if c2 == 0x70 || c2 == 0x6F || c2 == 0x75 || c2 == 0x73 || c2 == 0x72 {
              mayHavePattern = true
            }
          } else if matchesASCII(bytes, at: i, "github_pat_")
            || matchesASCII(bytes, at: i, "glpat-")
            || matchesASCII(bytes, at: i, "gsk_")
          {
            mayHavePattern = true
          }
        case 0x68:  // 'h' -> hf_
          if matchesASCII(bytes, at: i, "hf_") { mayHavePattern = true }
        case 0x6E:  // 'n' -> npm_
          if matchesASCII(bytes, at: i, "npm_") { mayHavePattern = true }
        case 0x70:  // 'p' -> pypi-
          if matchesASCII(bytes, at: i, "pypi-") { mayHavePattern = true }
        case 0x41:  // 'A' -> AIza, AQ., AKIA, ASIA, AWS_SECRET_ACCESS_KEY
          if matchesASCII(bytes, at: i, "AIza")
            || matchesASCII(bytes, at: i, "AQ.")
            || matchesASCII(bytes, at: i, "AKIA")
            || matchesASCII(bytes, at: i, "ASIA")
            || matchesASCII(bytes, at: i, "AWS_SECRET_ACCESS_KEY")
          {
            mayHavePattern = true
          }
        case 0x78:  // 'x' -> xox[baprs]-, xai-
          if matchesASCII(bytes, at: i, "xai-") {
            mayHavePattern = true
          } else if i + 4 < len && bytes[i + 1] == 0x6F && bytes[i + 2] == 0x78
            && bytes[i + 4] == 0x2D
          {
            let c3 = bytes[i + 3]
            if c3 == 0x62 || c3 == 0x61 || c3 == 0x70 || c3 == 0x72 || c3 == 0x73 {
              mayHavePattern = true
            }
          }
        case 0x42:  // 'B' -> Bearer\s, Basic\s
          if matchesASCII(bytes, at: i, "Bearer") && i + 6 < len && isASCIIWhitespace(bytes[i + 6])
          {
            mayHavePattern = true
          } else if matchesASCII(bytes, at: i, "Basic") && i + 5 < len
            && isASCIIWhitespace(bytes[i + 5])
          {
            mayHavePattern = true
          }
        case 0x76:  // 'v' -> vck_
          if matchesASCII(bytes, at: i, "vck_") { mayHavePattern = true }
        case 0x65:  // 'e' -> eyJ
          if matchesASCII(bytes, at: i, "eyJ") { mayHavePattern = true }
        default:
          break
        }
      }
      if mayHavePattern && digitCount >= 13 {
        return ScanHint(mayHavePattern: true, mayHaveCard: true)
      }
      i += 1
    }

    if (hasScheme && hasAt) || (digitCount >= 9 && hasDash) {
      mayHavePattern = true
    }
    return ScanHint(mayHavePattern: mayHavePattern, mayHaveCard: digitCount >= 13)
  }

  private static func scanHint(_ text: String) -> ScanHint {
    if let fast = text.utf8.withContiguousStorageIfAvailable(scanBytes) {
      return fast
    }
    var copy = text
    copy.makeContiguousUTF8()
    return copy.utf8.withContiguousStorageIfAvailable(scanBytes)
      ?? ScanHint(mayHavePattern: true, mayHaveCard: true)
  }

  /// Ultra-fast (<50 ns) zero-false-negative ASCII byte-signature prefilter.
  static func mightContainSecret(_ text: String) -> Bool {
    let hint = scanHint(text)
    return hint.mayHavePattern || hint.mayHaveCard
  }

  /// Validates a 13–19 digit payment card number with Luhn checksum and repeated-digit guard.
  static func passesLuhn(_ raw: String) -> Bool {
    var digits: [Int] = []
    digits.reserveCapacity(19)
    for u in raw.utf8 {
      if u >= 48 && u <= 57 {
        digits.append(Int(u - 48))
      }
    }
    guard digits.count >= 13 && digits.count <= 19 else { return false }
    if let first = digits.first, digits.allSatisfy({ $0 == first }) { return false }
    var sum = 0
    for (idx, d) in digits.reversed().enumerated() {
      if idx & 1 == 1 {
        let doubled = d * 2
        sum += doubled > 9 ? doubled - 9 : doubled
      } else {
        sum += d
      }
    }
    return sum % 10 == 0
  }

  /// Finds Luhn-valid 13–19 digit payment card ranges in UTF-16 code units,
  /// guarding against decimals, years (20xx/21xx), leading 0/1 IDs, and alphanumeric identifiers.
  private static func cardRanges(in text: [UInt16]) -> [Range<Int>] {
    @inline(__always) func isDigit(_ at: Int) -> Bool {
      at < text.count && text[at] >= 48 && text[at] <= 57
    }
    var found: [Range<Int>] = []
    var i = 0
    while i < text.count {
      guard isDigit(i) else {
        i += 1
        continue
      }
      let first = i
      var groups: [Range<Int>] = []
      while true {
        let start = i
        while isDigit(i) { i += 1 }
        groups.append(start..<i)
        guard i + 1 < text.count,
          text[i] == 0x20 || text[i] == 0x2D || text[i] == 0xA0 || text[i] == 0x202F,
          isDigit(i + 1)
        else { break }
        i += 1
      }
      guard i - first >= 13 else { continue }
      var a = 0
      while a < groups.count {
        if let last = lastCardGroup(text, groups, from: a) {
          found.append(groups[a].lowerBound..<groups[last].upperBound)
          a = last
        }
        a += 1
      }
    }
    return found
  }

  private static func lastCardGroup(
    _ text: [UInt16], _ groups: [Range<Int>], from a: Int
  ) -> Int? {
    func isWordChar(_ at: Int) -> Bool {
      guard text.indices.contains(at) else { return false }
      let u = text[at]
      if u == 95 { return true }  // '_'
      return Unicode.Scalar(u)?.properties.isAlphabetic == true
    }
    let start = groups[a].lowerBound
    let zero: UInt16 = 48
    // Payment cards always start with a 4+ digit group (unspaced 13-19, 4-4-4-4, 4-6-5, 4-4-4-4-3);
    // requiring >= 4 rejects calendar rows ("23 24 25 26 27 28 29") and 1-3 digit number tables.
    guard groups[a].count >= 4 else { return nil }
    // Reject word-attached IDs, leading 0/1 plain IDs/timestamps, and 20xx/21xx year prefixes.
    if isWordChar(start - 1)
      || text[start] == zero
      || text[start] == zero + 1
      || (text[start] == zero + 2 && start + 1 < text.count
        && (text[start + 1] == zero || text[start + 1] == zero + 1))
    {
      return nil
    }
    // Guard fractional decimals like 3.4111111111111111.
    let isDecimal = start >= 2 && text[start - 1] == 46 && text[start - 2] >= 48 && text[start - 2] <= 57
    var digits = 0
    var isEven = true
    var isLong = true
    var end: Int?
    for b in a..<groups.count {
      guard b - a < 5, digits + groups[b].count <= 19 else { break }
      digits += groups[b].count
      isEven = isEven && groups[b].count == groups[a].count
      isLong = isLong && (b == a || groups[b - 1].count >= 3)
      if digits >= 13, isEven || isLong, !(isDecimal && b == a),
        !isWordChar(groups[b].upperBound),
        passesLuhn(String(decoding: text[start..<groups[b].upperBound], as: UTF16.self))
      {
        end = b
      }
    }
    return end
  }

  /// Replaces detected secrets (API keys, JWTs, PEM private keys, Bearer tokens, SSNs,
  /// and Luhn-valid 13–19 digit cards) with `[REDACTED]`. Fast-returns untouched when clean.
  static func redact(_ text: String) -> String {
    let hint = scanHint(text)
    guard hint.mayHavePattern || hint.mayHaveCard else { return text }
    var out = text
    if hint.mayHavePattern, let fused = fusedSecretRegex?.regex {
      let range = NSRange(location: 0, length: (out as NSString).length)
      if fused.firstMatch(in: out, range: range) != nil {
        out = fused.stringByReplacingMatches(in: out, range: range, withTemplate: "[REDACTED]")
      }
    }
    if hint.mayHaveCard {
      let units = Array(out.utf16)
      let cards = cardRanges(in: units)
      if !cards.isEmpty {
        var mutable = out as NSString
        for card in cards.reversed() {
          mutable = mutable.replacingCharacters(in: NSRange(card), with: "[REDACTED]") as NSString
        }
        out = mutable as String
      }
    }
    return out
  }

  /// True when an app is a password manager or macOS keychain/authentication dialog.
  static func isSensitiveApp(bundleID: String, name: String) -> Bool {
    let bid = bundleID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    var appName = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if appName.hasSuffix(".app") { appName = String(appName.dropLast(4)) }

    if !bid.isEmpty {
      if sensitiveBundleIDs.contains(where: { $0.lowercased() == bid }) { return true }
      for prefix in sensitiveBundlePrefixes {
        if bid == prefix || bid.hasPrefix(prefix + ".") || bid.hasPrefix(prefix + "-") {
          return true
        }
      }
    }
    if !appName.isEmpty {
      for entry in sensitiveAppNames {
        if appName == entry || appName.hasPrefix(entry + " ") || appName.hasPrefix(entry + "-") {
          return true
        }
      }
    }
    return false
  }

  /// Conservative check for banking, payment-checkout, and password-vault URLs/hosts.
  static func isSensitiveHost(_ urlString: String) -> Bool {
    let trimmed = urlString.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }
    let rawHost: String
    if trimmed.contains("://") {
      guard let url = URL(string: trimmed),
        let scheme = url.scheme?.lowercased(),
        scheme == "http" || scheme == "https",
        let h = url.host, !h.isEmpty
      else { return false }
      rawHost = h
    } else {
      guard !trimmed.contains(where: \.isWhitespace) else { return false }
      let beforePath =
        trimmed.split(whereSeparator: { $0 == "/" || $0 == "?" || $0 == "#" }).first.map(
          String.init) ?? ""
      rawHost = beforePath.split(separator: ":").first.map(String.init) ?? ""
    }

    var host = rawHost.lowercased()
    while host.hasSuffix(".") { host.removeLast() }
    if host.hasPrefix("www."), host.dropFirst(4).contains(".") {
      host = String(host.dropFirst(4))
    }
    guard !host.isEmpty, host.contains(".") else { return false }

    for domain in sensitiveDomains {
      if host == domain || host.hasSuffix("." + domain) { return true }
    }
    let labels = host.split(separator: ".")
    if labels.count >= 3, let first = labels.first,
      sensitiveSubdomainLabels.contains(String(first))
    {
      return true
    }
    return false
  }

  /// Currently running sensitive password-manager / auth PIDs (for SCContentFilter cache validation).
  static func activeSensitivePIDs() -> Set<pid_t> {
    Set(
      NSWorkspace.shared.runningApplications
        .filter {
          !$0.isTerminated
            && isSensitiveApp(bundleID: $0.bundleIdentifier ?? "", name: $0.localizedName ?? "")
        }
        .map(\.processIdentifier))
  }

  /// Fast bounded AX traversal (<= 25 ms) locating visible `AXSecureTextField` frames in the frontmost
  /// window of `pid`, in global top-left display coordinates.
  static func secureFieldRects(pid: pid_t, displayBounds: CGRect) -> [CGRect] {
    guard pid > 0, pid != ProcessInfo.processInfo.processIdentifier,
      AXIsProcessTrusted(), displayBounds.width > 0, displayBounds.height > 0
    else { return [] }

    let deadline = ProcessInfo.processInfo.systemUptime + 0.025
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.015)

    var found: [CGRect] = []

    func appendIfVisible(_ rect: CGRect) {
      guard rect.width >= 4, rect.height >= 4 else { return }
      let clipped = rect.intersection(displayBounds)
      guard !clipped.isNull, clipped.width >= 4, clipped.height >= 4 else { return }
      if !found.contains(where: {
        abs($0.minX - clipped.minX) <= 2 && abs($0.minY - clipped.minY) <= 2
          && abs($0.width - clipped.width) <= 2 && abs($0.height - clipped.height) <= 2
      }) {
        found.append(clipped)
      }
    }

    func frameOf(_ el: AXUIElement) -> CGRect? {
      var posRef: CFTypeRef?
      var szRef: CFTypeRef?
      var pos = CGPoint.zero
      var sz = CGSize.zero
      guard
        AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posRef) == .success,
        AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &szRef) == .success,
        let posRef, let szRef,
        CFGetTypeID(posRef) == AXValueGetTypeID(), CFGetTypeID(szRef) == AXValueGetTypeID(),
        AXValueGetValue(posRef as! AXValue, .cgPoint, &pos),
        AXValueGetValue(szRef as! AXValue, .cgSize, &sz),
        sz.width >= 4, sz.height >= 4
      else { return nil }
      return CGRect(origin: pos, size: sz)
    }

    // Fast path: check currently focused element first in case it's deeply nested in a web view.
    var focusedElRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &focusedElRef)
      == .success,
      let focusedElRef, CFGetTypeID(focusedElRef) == AXUIElementGetTypeID()
    {
      let el = focusedElRef as! AXUIElement
      AXUIElementSetMessagingTimeout(el, 0.01)
      var roleRef: CFTypeRef?
      var subRef: CFTypeRef?
      _ = AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &roleRef)
      _ = AXUIElementCopyAttributeValue(el, kAXSubroleAttribute as CFString, &subRef)
      if (roleRef as? String) == "AXSecureTextField" || (subRef as? String) == "AXSecureTextField",
        let rect = frameOf(el)
      {
        appendIfVisible(rect)
      }
    }

    guard ProcessInfo.processInfo.systemUptime < deadline else { return found }

    var winRef: CFTypeRef?
    let gotWin =
      AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &winRef) == .success
      || AXUIElementCopyAttributeValue(app, kAXMainWindowAttribute as CFString, &winRef) == .success
    guard gotWin, let winRef, CFGetTypeID(winRef) == AXUIElementGetTypeID() else { return found }
    let win = winRef as! AXUIElement

    let attrs: CFArray = [
      kAXRoleAttribute, kAXSubroleAttribute, kAXPositionAttribute, kAXSizeAttribute,
      kAXChildrenAttribute,
    ] as CFArray

    var stack: [AXUIElement] = [win]
    var visited = 0
    while let el = stack.popLast(), visited < 220 {
      if ProcessInfo.processInfo.systemUptime >= deadline { break }
      visited += 1
      AXUIElementSetMessagingTimeout(el, 0.01)
      var valuesRef: CFArray?
      guard AXUIElementCopyMultipleAttributeValues(el, attrs, [], &valuesRef) == .success,
        let arr = valuesRef as? [Any], arr.count >= 5
      else { continue }

      let role = arr[0] as? String ?? ""
      let subrole = arr[1] as? String ?? ""
      if role == "AXSecureTextField" || subrole == "AXSecureTextField" {
        var pos = CGPoint.zero
        var sz = CGSize.zero
        if let pObj = arr[2] as AnyObject?, CFGetTypeID(pObj) == AXValueGetTypeID(),
          let sObj = arr[3] as AnyObject?, CFGetTypeID(sObj) == AXValueGetTypeID(),
          AXValueGetValue(pObj as! AXValue, .cgPoint, &pos),
          AXValueGetValue(sObj as! AXValue, .cgSize, &sz)
        {
          appendIfVisible(CGRect(origin: pos, size: sz))
        }
        continue
      }

      if let kids = arr[4] as? [AXUIElement], !kids.isEmpty {
        for k in kids.prefix(48).reversed() { stack.append(k) }
      }
    }
    return found
  }

  /// Draws solid dark opaque privacy masks over `AXSecureTextField` rects on `image` before encoding.
  /// Fast no-op when `rects` is empty or none intersect the captured display/ROI region.
  static func maskRects(
    _ rects: [CGRect], on image: CGImage, displayBounds: CGRect, roi: CGRect?
  ) -> CGImage {
    guard !rects.isEmpty, displayBounds.width > 0, displayBounds.height > 0 else { return image }

    let covered: CGRect
    if let roi, roi.width > 0, roi.height > 0 {
      let rx = max(0.0, min(1000.0, Double(roi.minX))) / 1000.0
      let ry = max(0.0, min(1000.0, Double(roi.minY))) / 1000.0
      let rw = max(0.0, min(1000.0 - rx * 1000.0, Double(roi.width))) / 1000.0
      let rh = max(0.0, min(1000.0 - ry * 1000.0, Double(roi.height))) / 1000.0
      covered = CGRect(
        x: displayBounds.minX + displayBounds.width * CGFloat(rx),
        y: displayBounds.minY + displayBounds.height * CGFloat(ry),
        width: max(1, displayBounds.width * CGFloat(rw)),
        height: max(1, displayBounds.height * CGFloat(rh)))
    } else {
      covered = displayBounds
    }

    let imgW = CGFloat(image.width)
    let imgH = CGFloat(image.height)
    let imageBounds = CGRect(x: 0, y: 0, width: imgW, height: imgH)
    var pixelBoxes: [CGRect] = []
    pixelBoxes.reserveCapacity(rects.count)

    for rect in rects {
      let inter = rect.intersection(covered)
      guard !inter.isNull, inter.width >= 1, inter.height >= 1 else { continue }
      let nx = (inter.minX - covered.minX) / covered.width
      let ny = (inter.minY - covered.minY) / covered.height
      let nw = inter.width / covered.width
      let nh = inter.height / covered.height
      let px = nx * imgW
      let pw = nw * imgW
      let ph = nh * imgH
      let py = imgH - (ny + nh) * imgH
      let padded = CGRect(x: px - 3, y: py - 2, width: pw + 6, height: ph + 4)
        .intersection(imageBounds)
      if !padded.isNull && padded.width >= 1 && padded.height >= 1 {
        pixelBoxes.append(padded)
      }
    }

    guard !pixelBoxes.isEmpty else { return image }

    let cs = image.colorSpace ?? CGColorSpaceCreateDeviceRGB()
    let ctx =
      CGContext(
        data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0,
        space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
      ?? CGContext(
        data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    guard let ctx else { return image }

    ctx.draw(image, in: imageBounds)
    ctx.setFillColor(CGColor(red: 0.05, green: 0.05, blue: 0.07, alpha: 1.0))
    for box in pixelBoxes {
      ctx.fill(box)
    }
    return ctx.makeImage() ?? image
  }
}
