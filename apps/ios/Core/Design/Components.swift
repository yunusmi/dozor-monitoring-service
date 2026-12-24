import SwiftUI

/// Buttons per the spec: primary = accent outline on a transparent fill, secondary = surface, ghost = text only. Height >= 44.
struct DZButtonStyle: ButtonStyle {
    enum Kind {
        case primary
        case secondary
        case ghost
    }

    let kind: Kind

    func makeBody(configuration: ButtonStyleConfiguration) -> some View {
        DZButtonBody(kind: kind, configuration: configuration)
    }
}

private struct DZButtonBody: View {
    let kind: DZButtonStyle.Kind
    let configuration: ButtonStyleConfiguration
    @Environment(\.isEnabled) private var isEnabled: Bool

    private var fill: Color {
        switch kind {
        case .secondary: return DZColor.surface
        default: return Color.clear
        }
    }

    private var stroke: Color {
        switch kind {
        case .primary: return DZColor.accent
        case .secondary: return DZColor.neutral700
        case .ghost: return Color.clear
        }
    }

    private var foreground: Color {
        switch kind {
        case .primary: return DZColor.accent
        case .secondary: return DZColor.text
        case .ghost: return DZColor.accent300
        }
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: DZRadius.md)
        return configuration.label
            .font(DZFont.inter(15, relativeTo: .body, weight: .medium))
            .foregroundColor(foreground)
            .frame(maxWidth: .infinity, minHeight: kind == .ghost ? DZLayout.minTap : DZLayout.buttonHeight)
            .background(shape.fill(fill))
            .overlay(shape.stroke(stroke, lineWidth: 1))
            .opacity(isEnabled ? (configuration.isPressed ? 0.7 : 1.0) : 0.45)
            .contentShape(Rectangle())
    }
}

/// Labelled input with an inline error line. Secure mode uses SecureField.
struct DZTextField: View {
    let label: LocalizedStringKey
    @Binding var text: String
    var isSecure: Bool = false
    var keyboard: UIKeyboardType = .default
    var contentType: UITextContentType? = nil
    var submitLabel: SubmitLabel = .next
    var errorText: String? = nil
    var onSubmit: () -> Void = {}

    var body: some View {
        VStack(alignment: .leading, spacing: DZSpace.s2) {
            Text(label)
                .font(DZFont.bodySmall)
                .foregroundColor(DZColor.neutral400)
            field
                .font(DZFont.body)
                .foregroundColor(DZColor.text)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled(true)
                .keyboardType(keyboard)
                .textContentType(contentType)
                .submitLabel(submitLabel)
                .onSubmit(onSubmit)
                .padding(.horizontal, 12)
                .frame(minHeight: DZLayout.fieldHeight)
                .background(RoundedRectangle(cornerRadius: DZRadius.md).fill(DZColor.surface))
                .overlay(
                    RoundedRectangle(cornerRadius: DZRadius.md)
                        .stroke(errorText == nil ? DZColor.neutral700 : DZColor.accent, lineWidth: 1)
                )
            if let message: String = errorText {
                Text(message)
                    .font(DZFont.caption)
                    .foregroundColor(DZColor.accent300)
            }
        }
    }

    @ViewBuilder
    private var field: some View {
        if isSecure {
            SecureField("", text: $text)
        } else {
            TextField("", text: $text)
        }
    }
}

/// The "Signal D" brand mark (T-486): the DozorMark asset, mark-on-light / mark-on-dark of design_handoffs/dozor-brand.
struct DZLogoMark: View {
    @Environment(\.colorScheme) private var colorScheme

    private static let side: CGFloat = 52
    /// Points per unit of the 64x64 SVG canvas.
    private static let unit: CGFloat = side / 64

    var body: some View {
        Image("DozorMark")
            .resizable()
            .scaledToFit()
            .frame(width: Self.side, height: Self.side)
            .overlay(glow)
            .accessibilityHidden(true)
    }

    /// mark-on-dark.svg glows the accent dot (feGaussianBlur 2.6, accent at .9); asset catalogs drop SVG filters,
    /// so the glow is drawn here over the dot (cx 30, cy 32, r 5.5). The light mark has none.
    @ViewBuilder
    private var glow: some View {
        if colorScheme == .dark {
            Circle()
                .fill(DZColor.accent.opacity(0.9))
                .frame(width: 11 * Self.unit, height: 11 * Self.unit)
                .blur(radius: 2.6 * Self.unit)
                .offset(x: (30 - 32) * Self.unit)
                .allowsHitTesting(false)
        }
    }
}
