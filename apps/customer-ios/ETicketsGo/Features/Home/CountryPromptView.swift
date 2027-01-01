import SwiftUI

/// Shown instead of a list when no market is known: nothing chosen, and the phone's time zone
/// names none of the countries we sell in. Guessing India or the United States would show the
/// wrong events and prices to everyone the guess is wrong for, so the customer is asked. The
/// same prompt as the Android app (customer-mobile city-picker.tsx `CountryPrompt`).
struct CountryPromptView: View {
    @Environment(AppContainer.self) private var container

    var body: some View {
        EmptyStateView(
            systemImage: "globe",
            title: "Choose your country",
            message: "Pick the country you are shopping in. You will see its events and prices. "
                + "You can change it any time from the button at the top."
        ) {
            VStack(spacing: ETGSpace.sm) {
                ForEach(Market.allCases) { market in
                    Button(market.name) { container.city.chooseAll(in: market) }
                        .buttonStyle(.etgSecondary)
                        .accessibilityIdentifier("country.prompt.\(market.code)")
                }
            }
            .frame(maxWidth: 260)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("country.prompt")
    }
}

#Preview {
    CountryPromptView().environment(AppContainer.preview)
}
