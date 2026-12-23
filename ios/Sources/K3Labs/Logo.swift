import SwiftUI

extension Color {
    init(hex: UInt32) {
        self.init(red: Double((hex >> 16) & 0xff) / 255, green: Double((hex >> 8) & 0xff) / 255, blue: Double(hex & 0xff) / 255)
    }
    static let k3Bg = Color(hex: 0x0b0b0c)
    static let k3Surface = Color(hex: 0x161618)
    static let k3Line = Color(hex: 0x2a2a2d)
    static let k3Text = Color(hex: 0xececee)
    static let k3Muted = Color(hex: 0x8c8c94)
    static let k3Warn = Color(hex: 0xf5a524)
}

extension UIColor {
    static let k3Bg = UIColor(red: 11 / 255, green: 11 / 255, blue: 12 / 255, alpha: 1)
}

/// The Kuro Code ensō: the same geometry as the desktop logo (src/components/Logo.jsx).
/// A ring of radius 36 around (50, 50), less a circle of radius 24.5 around (55, 45), in a 100 box.
struct Enso: Shape {
    func path(in rect: CGRect) -> Path {
        let s = min(rect.width, rect.height) / 100
        let ox = rect.midX - 50 * s
        let oy = rect.midY - 50 * s
        var p = Path()
        p.addEllipse(in: CGRect(x: ox + 14 * s, y: oy + 14 * s, width: 72 * s, height: 72 * s))
        p.addEllipse(in: CGRect(x: ox + 30.5 * s, y: oy + 20.5 * s, width: 49 * s, height: 49 * s))
        return p
    }
}

struct Logo: View {
    var size: CGFloat = 64
    var body: some View {
        Enso()
            .fill(Color(hex: 0xf4f4f5), style: FillStyle(eoFill: true))
            .frame(width: size, height: size)
            .accessibilityLabel("Kuro Code")
    }
}

struct Wordmark: View {
    var body: some View {
        HStack(spacing: 10) {
            Logo(size: 34)
            (Text("Kuro").fontWeight(.bold) + Text(" Code").fontWeight(.regular).foregroundColor(.k3Muted))
                .font(.system(size: 26))
                .foregroundStyle(Color.k3Text)
        }
    }
}
