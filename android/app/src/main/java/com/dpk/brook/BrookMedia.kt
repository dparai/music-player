package com.dpk.brook

import android.content.Context
import android.util.Log
import androidx.media3.common.util.UnstableApi
import androidx.media3.database.DatabaseProvider
import androidx.media3.database.StandaloneDatabaseProvider
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.cache.Cache
import androidx.media3.datasource.cache.CacheDataSource
import androidx.media3.datasource.cache.LeastRecentlyUsedCacheEvictor
import androidx.media3.datasource.cache.NoOpCacheEvictor
import androidx.media3.datasource.cache.SimpleCache
import androidx.media3.exoplayer.offline.DownloadManager
import java.io.File
import java.util.concurrent.Executors

/**
 * The player's storage. Two caches, both keyed by a song key chosen by the web UI (not by URL, because
 * the URL carries a login token that is the same for one user but must never decide what is stored):
 *
 *  - downloads: songs the user saved on the phone. Never evicted; removed only by the user.
 *  - stream: songs fetched ahead and ones already played, recent first, trimmed to [STREAM_CACHE_BYTES].
 *
 * Playback reads downloads first, then the stream cache, then the network, and only ever writes to the
 * stream cache, so a download is never touched by playback.
 */
@UnstableApi
object BrookMedia {
    const val STREAM_CACHE_BYTES = 1L * 1024 * 1024 * 1024

    private var ready = false
    lateinit var appContext: Context
        private set
    lateinit var databaseProvider: DatabaseProvider
        private set
    lateinit var downloadCache: SimpleCache
        private set
    lateinit var streamCache: SimpleCache
        private set
    lateinit var httpFactory: DefaultHttpDataSource.Factory
        private set
    lateinit var playbackFactory: DataSource.Factory
        private set
    lateinit var downloadManager: DownloadManager
        private set

    // Equaliser, preamp and song gain, in the player's audio path (shared by the player and the plugin).
    // One per player: a processor is stateful and cannot serve two audio sinks at once.
    val eqs = listOf(EqProcessor().apply { label = "A" }, EqProcessor().apply { label = "B" })
    @Volatile var crossfader: Crossfader? = null

    @Volatile var sound = SoundSettings()

    fun setMasterGain(g: Double) = eqs.forEach { it.setMasterGain(g) }

    fun applySound(s: SoundSettings) {
        sound = s
        eqs.forEach { it.update(s) }
        SoundSettings.save(appContext, s)
    }

    // Shuffle and repeat-one, shown as buttons on the notification and lock-screen player. The web UI owns the
    // play order, so it is told about a press (modesListener) and tells us its own state (setModes).
    @Volatile var shuffle = false
    @Volatile var repeatOne = false
    fun saveRepeat() = appContext.getSharedPreferences("modes", Context.MODE_PRIVATE).edit().putBoolean("repeatOne", repeatOne).apply()
    @Volatile var modesChanged: (() -> Unit)? = null    // the service redraws its buttons
    @Volatile var modesListener: (() -> Unit)? = null   // the plugin tells the web UI

    // The playing ExoPlayer (set by PlaybackService), for things that act on it from outside the service.
    @Volatile var player: androidx.media3.exoplayer.ExoPlayer? = null

    @Synchronized
    fun init(context: Context) {
        if (ready) return
        val app = context.applicationContext
        appContext = app
        databaseProvider = StandaloneDatabaseProvider(app)
        downloadCache = SimpleCache(File(app.filesDir, "downloads"), NoOpCacheEvictor(), databaseProvider)
        streamCache = SimpleCache(File(app.cacheDir, "stream"), LeastRecentlyUsedCacheEvictor(STREAM_CACHE_BYTES), databaseProvider)
        httpFactory = DefaultHttpDataSource.Factory()
            .setAllowCrossProtocolRedirects(true)
            .setConnectTimeoutMs(8_000)
            .setReadTimeoutMs(12_000)

        // network -> stream cache (read + write) -> downloads (read only)
        val streamLayer = CacheDataSource.Factory()
            .setCache(streamCache)
            .setUpstreamDataSourceFactory(DefaultDataSource.Factory(app, httpFactory))
            .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
        playbackFactory = CacheDataSource.Factory()
            .setCache(downloadCache)
            .setCacheWriteDataSinkFactory(null)
            .setUpstreamDataSourceFactory(streamLayer)
            .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)

        downloadManager = DownloadManager(
            app, databaseProvider, downloadCache,
            // Downloads read the network directly and write the downloads cache.
            DefaultDataSource.Factory(app, httpFactory),
            Executors.newFixedThreadPool(2),
        ).apply { maxParallelDownloads = 2 }
        sound = SoundSettings.load(app)
        repeatOne = app.getSharedPreferences("modes", Context.MODE_PRIVATE).getBoolean("repeatOne", false)
        eqs.forEach { it.update(sound) }
        ready = true
    }

    // The vinyl record (res/drawable/vinyl_art.xml) as PNG bytes: the lock-screen and notification art for
    // songs without a cover. Drawn once, then kept.
    val vinylArt: ByteArray by lazy {
        val d = androidx.core.content.ContextCompat.getDrawable(appContext, R.drawable.vinyl_art)!!
        val bmp = android.graphics.Bitmap.createBitmap(512, 512, android.graphics.Bitmap.Config.ARGB_8888)
        d.setBounds(0, 0, 512, 512)
        d.draw(android.graphics.Canvas(bmp))
        java.io.ByteArrayOutputStream().also { bmp.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it) }.toByteArray()
    }

    // Songs that were skipped because they would not play (read by the web UI: takeFailures).
    val failures: FailureLog by lazy {
        val prefs = appContext.getSharedPreferences("failures", Context.MODE_PRIVATE)
        FailureLog({ prefs.getString("log", null) }, { prefs.edit().putString("log", it).apply() })
    }

    // Forget the phone's copy of a streamed song (for example one stored with a wrong length).
    fun dropCached(key: String) {
        try { streamCache.removeResource(key) } catch (e: Exception) { Log.w("BrookPlayer", "dropCached $key: ${e.message}") }
    }

    // The whole song is in this cache.
    fun isFullyCached(cache: Cache, key: String): Boolean {
        val length = androidx.media3.datasource.cache.ContentMetadata.getContentLength(cache.getContentMetadata(key))
        return length > 0 && cache.isCached(key, 0, length)
    }
}
