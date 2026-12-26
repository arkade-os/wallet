#if !targetEnvironment(simulator)
#error("This test host is only for the iOS simulator")
#endif

import SwiftUI

@main
struct TestHost: App {
    var body: some Scene {
        WindowGroup {
            Color.clear
        }
    }
}
