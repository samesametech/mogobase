// Copied by `mogobase generate swift`: do not edit. The web's hooks, for SwiftUI.
import Observation
import SwiftUI

/// Whose database the hooks below it use. Another `Mogobase` starts the views below it afresh.
struct MogobaseProvider<Content: View>: View {
    private let mogobase: Mogobase
    private let content: Content

    init(_ mogobase: Mogobase, @ViewBuilder content: () -> Content) {
        self.mogobase = mogobase
        self.content = content()
    }

    var body: some View {
        content.environment(\.mogobase, mogobase).id(ObjectIdentifier(mogobase))
    }
}

nonisolated struct MogobaseProviderMissing: LocalizedError, CustomStringConvertible {
    let description = "[mogobase] @UseQuery and @UseMutation need a MogobaseProvider above their view"
    var errorDescription: String? { description }
}

/// The rows of a query handler, always as they are now: `@UseQuery({ $0.openTodos() }) var todos`.
/// `$todos.isLoading` and `$todos.error` tell an empty list from one not read yet.
@MainActor @propertyWrapper
struct UseQuery<Row: Sendable>: @preconcurrency DynamicProperty {
    @Environment(\.mogobase) private var mogobase
    @State private var state = MogobaseQueryState<Row>()
    private let handler: (Mogobase) -> MogobaseQuery<Row>

    init(_ handler: @escaping (Mogobase) -> MogobaseQuery<Row>) {
        self.handler = handler
    }

    var wrappedValue: [Row] { state.rows }
    var projectedValue: MogobaseQueryState<Row> { state }

    // SwiftUI calls it before each body: new arguments are a new query, the same ones go on.
    func update() {
        state.show(mogobase.map(handler))
    }
}

@MainActor @Observable
final class MogobaseQueryState<Row: Sendable> {
    private(set) var rows: [Row] = []
    private(set) var isLoading = true
    private(set) var error: (any Error)?
    @ObservationIgnored private var shown: String?
    @ObservationIgnored private var task: Task<Void, Never>?

    fileprivate func show(_ query: MogobaseQuery<Row>?) {
        let key = query?.key ?? "none"
        guard key != shown else { return }
        // Never the last arguments' rows under the new ones.
        if shown != nil { (rows, isLoading, error) = ([], true, nil) }
        shown = key
        task?.cancel()
        guard let query else { return failed(MogobaseProviderMissing()) }
        task = Task { [weak self] in
            var wait = 1
            while !Task.isCancelled {
                do {
                    for try await rows in try query.watch() {
                        if Task.isCancelled { return }
                        self?.rows = rows
                        self?.isLoading = false
                        self?.error = nil
                        wait = 1
                    }
                    return
                } catch {
                    if Task.isCancelled { return }
                    self?.failed(error)
                }
                // PowerSync's watch is over with its first error.
                try? await Task.sleep(for: .seconds(wait))
                wait = min(wait * 2, 30)
            }
        }
    }

    private func failed(_ error: any Error) {
        print("[mogobase] a query failed:", error)
        self.error = error
        isLoading = false
    }

    deinit { task?.cancel() }
}

/// A mutation handler as a function: `@UseMutation(Mogobase.addTodo) var addTodo`, then `addTodo("Milk")`.
@MainActor @propertyWrapper
struct UseMutation<each Argument: Sendable, Output: Sendable>: DynamicProperty {
    @Environment(\.mogobase) private var mogobase
    @State private var state = MogobaseMutationState()
    private let handler: @Sendable (Mogobase) -> @Sendable (repeat each Argument) async throws -> Output

    init(_ handler: @escaping @Sendable (Mogobase) -> @Sendable (repeat each Argument) async throws -> Output) {
        self.handler = handler
    }

    var wrappedValue: MogobaseMutation<repeat each Argument, Output> {
        MogobaseMutation(mogobase: mogobase, state: state, handler: handler)
    }
}

@MainActor
struct MogobaseMutation<each Argument: Sendable, Output: Sendable> {
    fileprivate let mogobase: Mogobase?
    fileprivate let state: MogobaseMutationState
    fileprivate let handler: @Sendable (Mogobase) -> @Sendable (repeat each Argument) async throws -> Output

    var isRunning: Bool { state.running > 0 }
    /// Why the last call failed on this device. What the server refuses later goes to `onRejected`.
    var error: (any Error)? { state.error }

    /// Runs to its end even if the view goes away. For the result: `try await addTodo("Milk").value`.
    @discardableResult
    func callAsFunction(_ argument: repeat each Argument) -> Task<Output, any Error> {
        let (mogobase, state, handler) = (mogobase, state, handler)
        state.running += 1
        return Task {
            defer { state.running -= 1 }
            do {
                guard let mogobase else { throw MogobaseProviderMissing() }
                let output = try await handler(mogobase)(repeat each argument)
                state.error = nil
                return output
            } catch {
                print("[mogobase] a mutation failed:", error)
                state.error = error
                throw error
            }
        }
    }
}

@MainActor @Observable
private final class MogobaseMutationState {
    var running = 0
    var error: (any Error)?
}

private struct MogobaseKey: EnvironmentKey {
    static let defaultValue: Mogobase? = nil
}

private extension EnvironmentValues {
    var mogobase: Mogobase? {
        get { self[MogobaseKey.self] }
        set { self[MogobaseKey.self] = newValue }
    }
}
