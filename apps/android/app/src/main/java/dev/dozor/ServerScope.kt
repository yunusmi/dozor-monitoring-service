package dev.dozor

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.ViewModelStoreOwner

/** A new identity on every switch, even when the user returns to the same URL. Main thread only. */
class ServerScope {
    var active = true
        private set
    private var signingIn = false

    fun startAuth(): Boolean {
        if (!active || signingIn) return false
        signingIn = true
        return true
    }

    fun finishAuth() {
        signingIn = false
    }

    fun retire(save: () -> Boolean): Boolean {
        if (!active || signingIn || !save()) return false
        active = false
        return true
    }
}

/** Retain screen models through rotation, but never through a server change in this or any other window. */
class ServerModels : ViewModel() {
    private var scope: ServerScope? = null
    private var owner: ViewModelStoreOwner? = null

    fun forServer(next: ServerScope): ViewModelStoreOwner {
        if (scope !== next) {
            owner?.viewModelStore?.clear()
            owner = object : ViewModelStoreOwner {
                override val viewModelStore = ViewModelStore()
            }
            scope = next
        }
        return checkNotNull(owner)
    }

    override fun onCleared() {
        owner?.viewModelStore?.clear()
    }
}
