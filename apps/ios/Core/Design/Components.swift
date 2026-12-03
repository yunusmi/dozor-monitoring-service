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

/// The brand mark from M1: accent outline square with a glow.
struct DZLogoMark: View {
    var body: some View {
        RoundedRectangle(cornerRadius: DZRadius.lg)
            .stroke(DZColor.accent, lineWidth: 1)
            .frame(width: 52, height: 52)
            .shadow(color: DZColor.accent.opacity(0.3), radius: 12)
            .overlay(
                Image(systemName: "eye.fill")
                    .font(.system(size: 24))
                    .foregroundColor(DZColor.accent)
            )
            .accessibilityHidden(true)
    }
}
