// Copied by `mogobase generate kotlin`: do not edit. The web's hooks, for Compose.
package mogobase

import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.retryWhen

private val LocalMogobase = staticCompositionLocalOf<Mogobase> { error("[mogobase] useQuery and useMutation need a MogobaseProvider above them") }

/** Whose database the hooks below it use. Another [Mogobase] starts what is below it afresh. */
@Composable
fun MogobaseProvider(mogobase: Mogobase, content: @Composable () -> Unit) =
    key(mogobase) { CompositionLocalProvider(LocalMogobase provides mogobase, content = content) }

/**
 * The rows of a query handler, always as they are now: `val todos by useQuery { openTodos() }`.
 * Without `by`, its [MogobaseQueryState.isLoading] and error tell an empty list from one not read yet.
 */
@Composable
fun <T : Any> useQuery(handler: Mogobase.() -> MogobaseQuery<T>): MogobaseQueryState<T> {
    // Asked on each recomposition: new arguments are a new query, the same ones go on.
    val query = LocalMogobase.current.handler()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val state = remember(query) { MogobaseQueryState<T>() }
    LaunchedEffect(query, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            var wait = 1_000L
            query.watch()
                .retryWhen { error, _ ->
                    System.err.println("[mogobase] a query failed: $error")
                    state.error = error
                    state.isLoading = false
                    // PowerSync's watch is over with its first error.
                    delay(wait)
                    wait = minOf(wait * 2, 30_000)
                    true
                }
                .collect {
                    state.value = it
                    state.isLoading = false
                    state.error = null
                    wait = 1_000
                }
        }
    }
    return state
}

@Stable
class MogobaseQueryState<T> : State<List<T>> {
    override var value: List<T> by mutableStateOf(emptyList())
        internal set
    var isLoading by mutableStateOf(true)
        internal set
    var error: Throwable? by mutableStateOf(null)
        internal set
}

// The app's, not the screen's: a write goes on when the screen that made it is left.
private val writes = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

/** A mutation handler as a function: `val addTodo = useMutation(Mogobase::addTodo)`, then `addTodo("Milk")`. */
@Stable
abstract class MogobaseMutation<R> {
    private var running by mutableIntStateOf(0)
    val isRunning get() = running > 0

    /** Why the last call failed on this device. What the server refuses later goes to `onRejected`. */
    var error: Throwable? by mutableStateOf(null)
        private set

    /** Runs to its end even if the screen goes away. For the result: `addTodo("Milk").await()`. */
    protected fun start(call: suspend () -> R): Deferred<R> = writes.async {
        running++
        try {
            call().also { error = null }
        } catch (failure: Throwable) {
            // A timeout of the handler's own is a failure like another.
            if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
            System.err.println("[mogobase] a mutation failed: $failure")
            error = failure
            throw failure
        } finally {
            running--
        }
    }
}

class Mutation0<R>(private val call: suspend () -> R) : MogobaseMutation<R>() {
    operator fun invoke() = start { call() }
}

class Mutation1<A, R>(private val call: suspend (A) -> R) : MogobaseMutation<R>() {
    operator fun invoke(a: A) = start { call(a) }
}

class Mutation2<A, B, R>(private val call: suspend (A, B) -> R) : MogobaseMutation<R>() {
    operator fun invoke(a: A, b: B) = start { call(a, b) }
}

class Mutation3<A, B, C, R>(private val call: suspend (A, B, C) -> R) : MogobaseMutation<R>() {
    operator fun invoke(a: A, b: B, c: C) = start { call(a, b, c) }
}

@Composable
fun <R> useMutation(handler: suspend Mogobase.() -> R): Mutation0<R> {
    val mogobase = LocalMogobase.current
    val latest by rememberUpdatedState(handler)
    return remember(mogobase) { Mutation0 { latest(mogobase) } }
}

@Composable
fun <A, R> useMutation(handler: suspend Mogobase.(A) -> R): Mutation1<A, R> {
    val mogobase = LocalMogobase.current
    val latest by rememberUpdatedState(handler)
    return remember(mogobase) { Mutation1 { a -> latest(mogobase, a) } }
}

@Composable
fun <A, B, R> useMutation(handler: suspend Mogobase.(A, B) -> R): Mutation2<A, B, R> {
    val mogobase = LocalMogobase.current
    val latest by rememberUpdatedState(handler)
    return remember(mogobase) { Mutation2 { a, b -> latest(mogobase, a, b) } }
}

@Composable
fun <A, B, C, R> useMutation(handler: suspend Mogobase.(A, B, C) -> R): Mutation3<A, B, C, R> {
    val mogobase = LocalMogobase.current
    val latest by rememberUpdatedState(handler)
    return remember(mogobase) { Mutation3 { a, b, c -> latest(mogobase, a, b, c) } }
}
