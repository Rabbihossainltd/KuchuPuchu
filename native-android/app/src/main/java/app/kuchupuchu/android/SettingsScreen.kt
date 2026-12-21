package app.kuchupuchu.android

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import androidx.core.content.ContextCompat
import androidx.compose.material.icons.filled.AccountCircle
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.Shield
import androidx.compose.ui.draw.scale
import androidx.compose.material.icons.filled.Bluetooth
import androidx.compose.material.icons.filled.Contacts
import androidx.compose.material.icons.filled.Favorite
import androidx.compose.material.icons.filled.GroupAdd
import androidx.compose.material.icons.filled.LocationOn
import androidx.compose.material.icons.filled.Language
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.PermMedia
import androidx.compose.material.icons.filled.PhoneAndroid
import androidx.compose.material.icons.filled.School
import androidx.compose.material.icons.filled.Schedule
import androidx.compose.material.icons.filled.Videocam
import androidx.compose.material.icons.filled.VisibilityOff
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material.icons.filled.Block
import androidx.compose.material.icons.filled.BugReport
import androidx.compose.material.icons.filled.VolumeUp
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.LibraryMusic
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Logout
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Done
import androidx.compose.material.icons.filled.NoiseAware
import androidx.compose.material.icons.filled.NotificationsActive
import androidx.compose.material.icons.filled.Palette
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Key
import androidx.compose.material.icons.filled.SystemUpdate
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.navigation.NavController
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject

/**
 * Settings — locked design #10 "Warm Banner":
 * amber gradient profile banner + white list-card rows + red logout.
 */
/* ---------------- shared settings rows (owner round 30/31) ---------------- */

@Composable
private fun SectionCard(content: @Composable () -> Unit) {
    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 14.dp)
            .clip(RoundedCornerShape(16.dp))
            .background(Card),
    ) { content() }
}

/** Owner round 31: compact — one line of label, value on the right, 12dp tall. */
@Composable
private fun SettingRow(
    icon: ImageVector?,
    label: String,
    value: String,
    clickable: Boolean = true,
    statusGlyph: Boolean = false,
    onClick: () -> Unit,
) {
    val haptics = rememberHaptics()
    Row(
        Modifier
            .fillMaxWidth()
            .let { m -> if (clickable) m.clickable { haptics.tap(); onClick() } else m }
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (statusGlyph) {
            StatusGlyphIcon(ActionBlueDeep, 20.dp)
        } else {
            Icon(icon!!, contentDescription = label, tint = ActionBlueDeep, modifier = Modifier.size(20.dp))
        }
        Spacer(Modifier.width(12.dp))
        Text(label, fontSize = 14.5.sp, color = Ink, fontWeight = FontWeight.Medium, maxLines = 1, modifier = Modifier.weight(1f))
        Text(value, fontSize = 13.sp, color = Muted, maxLines = 1, modifier = Modifier.padding(start = 8.dp))
    }
}


@Composable
private fun ToggleRow(icon: ImageVector, label: String, checked: Boolean, onChange: (Boolean) -> Unit) {
    // Owner round 32 (item 40): a switch flip has its own on / off feel.
    val haptics = rememberHaptics()
    Row(
        Modifier
            .fillMaxWidth()
            .padding(start = 16.dp, top = 2.dp, bottom = 2.dp, end = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(icon, label, tint = ActionBlueDeep, modifier = Modifier.size(20.dp))
        Spacer(Modifier.width(12.dp))
        Text(label, fontSize = 14.5.sp, color = Ink, fontWeight = FontWeight.Medium, maxLines = 1, modifier = Modifier.weight(1f))
        // r76-23: the owner's animated toggle, app-wide.
        AnimatedToggleSwitch(
            checked = checked,
            onCheckedChange = { on ->
                haptics.toggle(on)
                onChange(on)
            },
            modifier = Modifier.scale(0.85f),
        )
    }
}

/** The hub entries: icon + name, chevron on the right. */
@Composable
private fun HubRow(icon: ImageVector, label: String, onClick: () -> Unit) {
    val haptics = rememberHaptics()
    Row(
        Modifier
            .fillMaxWidth()
            .clickable { haptics.tap(); onClick() }
            .padding(horizontal = 16.dp, vertical = 13.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(icon, contentDescription = label, tint = ActionBlueDeep, modifier = Modifier.size(21.dp))
        Spacer(Modifier.width(14.dp))
        Text(label, fontSize = 15.sp, color = Ink, fontWeight = FontWeight.Medium, maxLines = 1, modifier = Modifier.weight(1f))
        Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, tint = Muted, modifier = Modifier.size(20.dp))
    }
}

@Composable
fun SubScreenHeader(title: String, onBack: () -> Unit, trailing: @Composable () -> Unit = {}) {
    Row(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 4.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        IconButton(onClick = onBack) {
            Icon(Icons.AutoMirrored.Filled.KeyboardArrowLeft, "Back", tint = Ink, modifier = Modifier.size(26.dp))
        }
        Text(title, fontSize = 20.sp, fontWeight = FontWeight.Bold, color = Ink)
        Spacer(Modifier.weight(1f))
        trailing()
        Spacer(Modifier.width(16.dp))
    }
}

private val PRIVACY_LEVELS = listOf("nobody" to "No one", "contacts" to "Contacts only", "public" to "Public")
private val ISO_LEVELS = listOf("Normal", "Medium", "Aggressive")

private fun privacyLabel(level: String): String = PRIVACY_LEVELS.firstOrNull { it.first == level }?.second ?: "Public"

/* ---------------- Settings hub (owner round 31) ---------------- */

/**
 * Owner round 31: Settings is a HUB — five entries, each its own screen
 * (Privacy / Appearance / Devices / Permissions / App). Nothing inline here.
 */
@Composable
fun SettingsScreen(nav: NavController) {
    val haptics = rememberHaptics()
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    var confirmLogout by remember { mutableStateOf(false) }
    // §13.13: the hub shows the linked-account state — but only once this
    // install has ever exchanged with the core, so merely opening Settings
    // never provisions anything.
    var vxState by remember { mutableStateOf(if (CoreApi.token == null) "Not linked" else "…") }
    LaunchedEffect(Unit) {
        if (CoreApi.token == null) return@LaunchedEffect
        vxState = withContext(Dispatchers.IO) {
            runCatching { CoreApi.get(ctx, "/api/links") }.fold(
                onSuccess = { answer ->
                    if (answer.optJSONArray("links")?.length() ?: 0 > 0) "Linked" else "Not linked"
                },
                onFailure = { "Not linked" },
            )
        }
    }

    Column(
        Modifier
            .fillMaxSize()
            .background(Cream)
            .statusBarsPadding()
            .navigationBarsPadding()
            .verticalScroll(rememberScrollState()),
    ) {
        SubScreenHeader("Settings", onBack = { nav.popBackStack() })
        SectionCard {
            HubRow(Icons.Filled.Lock, "Privacy") { nav.navigate("settings/privacy") }
            HubRow(Icons.Filled.Palette, "Appearance") { nav.navigate("settings/appearance") }
            HubRow(Icons.Filled.PhoneAndroid, "Devices") { nav.navigate("settings/devices") }
            HubRow(Icons.Filled.Shield, "Permissions") { nav.navigate("settings/permissions") }
            SettingRow(Icons.Filled.School, "VintoxBd account", vxState) { nav.navigate("settings/vintoxbd") }
            HubRow(Icons.Filled.Info, "App") { nav.navigate("settings/app") }
        }
        Spacer(Modifier.height(18.dp))
        Row(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp)
                .clip(RoundedCornerShape(16.dp))
                .background(Red.copy(alpha = 0.12f))
                .clickable { haptics.tap(); confirmLogout = true }
                .padding(horizontal = 16.dp, vertical = 13.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(Icons.AutoMirrored.Filled.Logout, contentDescription = "Log out", tint = Red, modifier = Modifier.size(21.dp))
            Spacer(Modifier.width(12.dp))
            Text("Log out", color = Red, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
        }
        Spacer(Modifier.height(32.dp))
    }

    if (confirmLogout) {
        KpConfirmSheet(
            title = "Log out?",
            confirmLabel = "Log out",
            danger = true,
            onDismiss = { confirmLogout = false },
            onConfirm = {
                confirmLogout = false
                scope.launch {
                    // deviceId travels with the logout so the worker removes
                    // this install's push row in the same request: while the
                    // bearer is still valid, and without touching the user's
                    // other devices.
                    // Owner round 28: the accepted FCM token travels too, so
                    // the worker deletes exactly this push row even if the
                    // session had already been revoked (a 401 here used to
                    // leave the row behind = notifications after logout).
                    runCatching {
                        withContext(Dispatchers.IO) {
                            Api.post(
                                "/api/auth/logout",
                                org.json.JSONObject()
                                    .put("deviceId", KpPush.deviceId(ctx))
                                    .put("pushToken", KpPush.registeredToken(ctx) ?: ""),
                            )
                        }
                    }
                    KpPush.unregister()
                    KpNotify.cancelAll(ctx)
                    Store.signOut(ctx)
                }
            },
        )
    }
}

/* ---------------- Settings › VintoxBd account (plan §13.13) ---------------- */

/**
 * What the ceremony grants — the core's own two permissions, in the wording the
 * website approval screen uses (LINK_PERMISSIONS in the worker), so the app
 * never promises more than the website grants.
 */
private val VX_LINK_PERMISSIONS = listOf(
    "See the courses and batches this website account bought",
    "Join those live classes and record attendance",
)

/**
 * The linked-account state and the secure “Link VintoxBd account” entry.
 *
 * The app is KuchuPuchu and chats/calls work with nobody linked (§13.2); linking
 * exists so an app identity can inherit the private VintoxBd side — bought
 * courses, batches and live-class access. The ceremony is the core's: this
 * screen shows a short-lived one-time code, the student approves it on the
 * website where both identities and the requested permissions are shown, and
 * the app learns the outcome. Nothing here merges accounts, and the code is
 * never stored — it lives in this screen's memory until it expires.
 */
@Composable
fun VintoxBdAccountScreen(nav: NavController) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberHaptics()

    var loading by remember { mutableStateOf(true) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf("") }
    var notice by remember { mutableStateOf("") }
    var link by remember { mutableStateOf<JSONObject?>(null) }
    var approval by remember { mutableStateOf<JSONObject?>(null) }
    var secondsLeft by remember { mutableIntStateOf(0) }
    var askUnlink by remember { mutableStateOf(false) }
    // Owner 2026-10-25 (item 8): a link that lands while this screen is open
    // gets its own success screen — a tick, one sentence, and the way back in.
    var justLinked by remember { mutableStateOf(false) }
    // The browser normally takes over within a second. If this screen is still
    // on top after eight, one quiet line offers to try again — no buttons.
    var browserLate by remember { mutableStateOf(false) }

    // The one place that opens the approval screen on the website. A blank link
    // leaves the student on this screen with the code, so nothing is a dead end.
    fun openApproval(url: String) {
        if (url.isBlank()) return
        runCatching {
            ctx.startActivity(
                Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            )
        }.onFailure {
            // No browser at all: say where to approve instead of printing a code.
            notice = "No browser found on this phone. Open vintoxbd.online on any device and approve there."
        }
    }

    // The signed consent URL for a request the app just started.
    fun consentUrl(request: JSONObject?): String {
        if (request == null) return ""
        // Always the website: a server-supplied link on the worker's own host has no page.
        return "https://vintoxbd.online/link/" + Uri.encode(request.optString("id")) +
            "?signature=" + Uri.encode(request.optString("signature"))
    }

    fun readLinks(announceRevocation: Boolean) {
        scope.launch {
            try {
                val answer = CoreApi.getAsync(ctx, "/api/links")
                val first = answer.optJSONArray("links")?.optJSONObject(0)
                if (first == null && announceRevocation && LinkMemory.seen(ctx)) {
                    // Revoked elsewhere (or by an entitlement change): say so and
                    // offer the re-auth path instead of pretending "never linked".
                    notice =
                        "This app is no longer linked to VintoxBd. Link it again to keep your " +
                            "courses and class access."
                    LinkMemory.markSeen(ctx, false)
                }
                if (first != null) LinkMemory.markSeen(ctx, true)
                link = first
                error = ""
            } catch (e: Exception) {
                error = (e as? CoreApi.CoreError)?.message ?: "Can't reach VintoxBd right now."
            } finally {
                loading = false
            }
        }
    }

    LaunchedEffect(Unit) { readLinks(announceRevocation = true) }

    // kuchupuchu://linked came back from the browser: read the outcome at once
    // instead of waiting for the next poll tick.
    val linkReturn by MainActivity.pendingLinkReturn.collectAsState()
    LaunchedEffect(linkReturn) {
        if (linkReturn == null) return@LaunchedEffect
        MainActivity.pendingLinkReturn.value = null
        runCatching { CoreApi.getAsync(ctx, "/api/links") }
            .getOrNull()?.optJSONArray("links")?.optJSONObject(0)?.let { fresh ->
                link = fresh
                approval = null
                justLinked = true
                LinkMemory.markSeen(ctx, true)
                haptics.tap()
            }
    }

    // A code is only good for a few minutes: the countdown is the screen's, and
    // the outcome is polled — a denial or an approval both end the wait.
    LaunchedEffect(approval?.optString("id")) {
        browserLate = false
        if (approval != null) {
            kotlinx.coroutines.delay(8_000)
            if (approval != null) browserLate = true
        }
    }

    LaunchedEffect(approval?.optString("id")) {
        val id = approval?.optString("id").orEmpty()
        if (id.isBlank()) return@LaunchedEffect
        while (true) {
            delay(4_000)
            val answer = runCatching { CoreApi.getAsync(ctx, "/api/links/approvals/$id") }
                .getOrNull() ?: continue
            when (answer.optJSONObject("approval")?.optString("status")) {
                "APPROVED" -> {
                    val fresh = answer.optJSONObject("link")
                        ?: runCatching { CoreApi.getAsync(ctx, "/api/links") }
                            .getOrNull()?.optJSONArray("links")?.optJSONObject(0)
                    link = fresh
                    approval = null
                    notice = ""
                    justLinked = true
                    LinkMemory.markSeen(ctx, true)
                    haptics.tap()
                }
                "DENIED" -> {
                    approval = null
                    notice = "The website declined this link. Ask for a new code when you're ready."
                }
                "EXPIRED" -> {
                    approval = null
                    notice = "That code expired. Ask for a new one."
                }
            }
        }
    }

    if (approval != null) {
        LaunchedEffect(approval?.optString("id"), approval?.optString("expiresAt")) {
            val expires = approval?.optString("expiresAt").orEmpty()
            while (true) {
                secondsLeft = secondsFromDhaka(expires)
                if (secondsLeft <= 0) break
                delay(1_000)
            }
        }
    }

    Column(
        Modifier
            .fillMaxSize()
            .background(Cream)
            .statusBarsPadding()
            .navigationBarsPadding()
            .verticalScroll(rememberScrollState()),
    ) {
        SubScreenHeader("VintoxBd account", onBack = { nav.popBackStack() })

        if (loading) {
            Row(
                Modifier.fillMaxWidth().padding(24.dp),
                horizontalArrangement = Arrangement.Center,
            ) { CircularProgressIndicator(modifier = Modifier.size(22.dp), color = ActionBlueDeep) }
            return@Column
        }

        if (error.isNotBlank()) {
            SectionCard {
                Column(Modifier.padding(16.dp)) {
                    Text(error, fontSize = 13.5.sp, color = Red)
                    Spacer(Modifier.height(12.dp))
                    ActionBtn("Try again", Modifier.fillMaxWidth(), true) {
                        loading = true
                        readLinks(announceRevocation = false)
                    }
                }
            }
            Spacer(Modifier.height(32.dp))
            return@Column
        }

        val current = link
        val waiting = approval
        when {
            justLinked -> {
                // ---- just linked -------------------------------------------
                // Owner 2026-10-25 (item 8): a finished bind says so plainly —
                // green tick, the outcome in one line, one way back into the app.
                SectionCard {
                    Column(
                        Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 24.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Box(
                            Modifier
                                .size(66.dp)
                                .clip(CircleShape)
                                .background(Color(0xFF16A34A)),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                Icons.Filled.Done,
                                contentDescription = null,
                                tint = Color.White,
                                modifier = Modifier.size(34.dp),
                            )
                        }
                        Spacer(Modifier.height(14.dp))
                        Text(
                            "Binding successful",
                            fontSize = 19.sp,
                            fontWeight = FontWeight.Bold,
                            color = Ink,
                        )
                        Spacer(Modifier.height(7.dp))
                        Text(
                            "KuchuPuchu and your VintoxBd account are linked. Courses, batches and " +
                                "live classes now appear in this app.",
                            fontSize = 13.sp,
                            color = Muted,
                            textAlign = TextAlign.Center,
                        )
                        Spacer(Modifier.height(18.dp))
                        // Owner 2026-10-26 (item 1): the app is ALREADY open, so
                        // a button that "opens KuchuPuchu" from inside KuchuPuchu
                        // was the funny part. The same gold button now takes the
                        // student to the thing the link bought them: the class.
                        GoldBtn("Open class", Modifier.fillMaxWidth(), true) {
                            haptics.tap()
                            justLinked = false
                            nav.navigate("classroom")
                        }
                    }
                }
            }

            current != null -> {
                // ---- linked -------------------------------------------------
                SectionCard {
                    Column(Modifier.padding(16.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                current.optJSONObject("counterpart")?.optString("displayName")
                                    ?.takeIf { it.isNotBlank() } ?: "VintoxBd account",
                                fontSize = 16.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = Ink,
                            )
                            Spacer(Modifier.width(6.dp))
                            // §13.12: the same origin badge every other surface draws.
                            RealmBadge(realmOf(current.optJSONObject("counterpart")), 14.dp)
                        }
                        Text(
                            "@" + current.optJSONObject("counterpart")?.optString("username").orEmpty(),
                            fontSize = 13.sp,
                            color = Muted,
                            modifier = Modifier.padding(top = 2.dp),
                        )
                        Text(
                            "Linked " + listStamp(current.optString("createdAt")),
                            fontSize = 12.5.sp,
                            color = Muted,
                            modifier = Modifier.padding(top = 6.dp),
                        )
                        Spacer(Modifier.height(10.dp))
                        Text("This link lets the app:", fontSize = 13.sp, color = Ink)
                        VX_LINK_PERMISSIONS.forEach { line ->
                            Row(Modifier.padding(top = 4.dp)) {
                                Icon(Icons.Filled.Check, null, tint = ActionBlueDeep, modifier = Modifier.size(15.dp))
                                Spacer(Modifier.width(8.dp))
                                Text(line, fontSize = 12.5.sp, color = Muted)
                            }
                        }
                    }
                }
                Spacer(Modifier.height(12.dp))
                SectionCard {
                    SettingRow(Icons.Filled.School, "Class", "Enrolled VintoxBd classes") {
                        nav.navigate("classroom")
                    }
                }
                Spacer(Modifier.height(18.dp))
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 14.dp)
                        .clip(RoundedCornerShape(16.dp))
                        .background(Red.copy(alpha = 0.12f))
                        .clickable { haptics.tap(); askUnlink = true }
                        .padding(horizontal = 16.dp, vertical = 13.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(Icons.Filled.Block, contentDescription = "Unlink", tint = Red, modifier = Modifier.size(21.dp))
                    Spacer(Modifier.width(12.dp))
                    Text("Unlink VintoxBd account", color = Red, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
                }
            }

            waiting != null -> {
                // ---- waiting for the website's consent screen ----------------
                // Owner 2026-10-25 (item 8): the link opens by itself the
                // moment "Link VintoxBd account" is tapped, so this screen has
                // no buttons at all — no copy, no cancel, no second "open".
                // It just says what the phone is doing and how long is left.
                SectionCard {
                    Column(
                        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 22.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(30.dp),
                            color = ActionBlueDeep,
                            strokeWidth = 2.6.dp,
                        )
                        Spacer(Modifier.height(14.dp))
                        // Owner 2026-10-26 (item 5): a waiting line stays ONE
                        // line. Two-line headings in 16sp read as an alarm.
                        Text(
                            "Finish in the browser",
                            fontSize = 15.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = Ink,
                            textAlign = TextAlign.Center,
                            maxLines = 1,
                            softWrap = false,
                        )
                        Spacer(Modifier.height(6.dp))
                        Text(
                            "VintoxBd is open with both accounts and what this link grants. " +
                                "Tick the box and tap Continue — this screen finishes by itself.",
                            fontSize = 12.5.sp,
                            color = Muted,
                            textAlign = TextAlign.Center,
                        )
                        Spacer(Modifier.height(14.dp))
                        Row(
                            Modifier
                                .clip(RoundedCornerShape(999.dp))
                                .background(ActionBlueDeep.copy(alpha = 0.10f))
                                .padding(horizontal = 14.dp, vertical = 7.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Icon(Icons.Filled.Schedule, null, tint = ActionBlueDeep, modifier = Modifier.size(15.dp))
                            Spacer(Modifier.width(7.dp))
                            Text(
                                if (secondsLeft > 0) "Waiting · expires in ${secondsLeft / 60}:%02d".format(secondsLeft % 60)
                                else "Waiting for VintoxBd…",
                                fontSize = 12.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = ActionBlueDeep,
                            )
                        }
                        if (browserLate) {
                            Spacer(Modifier.height(12.dp))
                            // Owner 2026-10-26 (item 5): this hint wrapped to
                            // two underlined lines and shouted. One short line,
                            // small, still tappable.
                            Text(
                                "Browser didn't open? Open again",
                                fontSize = 11.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = ActionBlueDeep,
                                textAlign = TextAlign.Center,
                                maxLines = 1,
                                softWrap = false,
                                textDecoration = TextDecoration.Underline,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(8.dp))
                                    .clickable { openApproval(consentUrl(waiting)) }
                                    .padding(horizontal = 6.dp, vertical = 3.dp),
                            )
                        }
                    }
                }
            }

            else -> {
                // ---- not linked ---------------------------------------------
                SectionCard {
                    Column(Modifier.padding(16.dp)) {
                        Text("Link this app to your VintoxBd account", fontSize = 15.5.sp, fontWeight = FontWeight.SemiBold, color = Ink)
                        Spacer(Modifier.height(6.dp))
                        Text(
                            "Chat and calls work without linking. Link to inherit the VintoxBd side of your account.",
                            fontSize = 12.5.sp,
                            color = Muted,
                        )
                        Spacer(Modifier.height(10.dp))
                        VX_LINK_PERMISSIONS.forEach { line ->
                            Row(Modifier.padding(top = 4.dp)) {
                                Icon(Icons.Filled.Check, null, tint = ActionBlueDeep, modifier = Modifier.size(15.dp))
                                Spacer(Modifier.width(8.dp))
                                Text(line, fontSize = 12.5.sp, color = Muted)
                            }
                        }
                        Spacer(Modifier.height(6.dp))
                    }
                }
                Spacer(Modifier.height(18.dp))
                ActionBtn("Link VintoxBd account", Modifier.fillMaxWidth().padding(horizontal = 14.dp), !busy) {
                    if (busy) return@ActionBtn
                    busy = true
                    scope.launch {
                        try {
                            val answer = CoreApi.postAsync(
                                ctx,
                                "/api/links/approvals",
                                JSONObject().put("targetRealm", "vx"),
                            )
                            approval = answer.optJSONObject("approval")
                            secondsLeft = secondsFromDhaka(approval?.optString("expiresAt").orEmpty())
                            // Google-account-binding shape: the browser opens on the
                            // signed-in VintoxBd account, which names both accounts
                            // and the access being granted, then one Continue. The
                            // code stays on this screen only as the fallback.
                            openApproval(consentUrl(approval))
                            notice = ""
                        } catch (e: CoreApi.CoreError) {
                            when (e.code) {
                                "ALREADY_LINKED" -> readLinks(announceRevocation = false)
                                "APPROVAL_OPEN" ->
                                    notice =
                                        "A code is already waiting for approval (it works for ten minutes). " +
                                            "Approve it on the website, or ask again after it expires."
                                else -> error = e.message ?: "Could not start linking."
                            }
                        } catch (e: Exception) {
                            error = "Could not start linking."
                        } finally {
                            busy = false
                        }
                    }
                }
            }
        }

        if (notice.isNotBlank()) {
            Spacer(Modifier.height(16.dp))
            SectionCard {
                Text(notice, fontSize = 13.sp, color = Ink, modifier = Modifier.padding(16.dp))
            }
        }
        Spacer(Modifier.height(32.dp))
    }

    if (askUnlink) {
        KpConfirmSheet(
            title = "Unlink VintoxBd account?",
            text = "The app keeps working. Courses, batches and live classes stop appearing here until you link again.",
            confirmLabel = "Unlink",
            danger = true,
            onDismiss = { askUnlink = false },
            onConfirm = {
                askUnlink = false
                busy = true
                scope.launch {
                    val id = link?.optString("id").orEmpty()
                    try {
                        if (id.isNotBlank()) CoreApi.postAsync(ctx, "/api/links/$id/revoke")
                        link = null
                        LinkMemory.markSeen(ctx, false)
                        notice = "Unlinked. Link again whenever you need your courses here."
                    } catch (e: Exception) {
                        error = (e as? CoreApi.CoreError)?.message ?: "Could not unlink right now."
                    } finally {
                        busy = false
                    }
                }
            },
        )
    }
}

/** Whole seconds until a Dhaka-zone ISO instant, floored at zero. */
private fun secondsFromDhaka(iso: String): Int {
    if (iso.isBlank()) return 0
    return try {
        val left = java.time.Duration.between(java.time.Instant.now(), java.time.Instant.parse(iso))
        left.seconds.coerceAtLeast(0).toInt()
    } catch (e: Exception) {
        0
    }
}

/* ---------------- Settings › Privacy ---------------- */

@Composable
fun PrivacySettingsScreen(nav: NavController) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val me = remember { mutableStateOf(Store.me ?: JSONObject()) }
    var picker by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    // Owner round 35 (item 3): hoisted — the row shows it, the sheet picks it.
    var isoLevel by remember { mutableStateOf(VoiceIsolation.getLevel(ctx)) }
    // r76-26: the row's one-line proof + the sheet it opens.
    var keyBackup by remember { mutableStateOf(false) }
    val backupState = remember { mutableStateOf("…") }
    LaunchedEffect(keyBackup) {
        val b = E2eeMsg.remoteBackup()
        backupState.value =
            when {
                b.startsWith("KP2.") -> "On (locked)"
                b.isNotBlank() -> "Legacy — lock it"
                else -> "Off (device only)"
            }
    }

    LaunchedEffect(Unit) {
        runCatching {
            me.value = withContext(Dispatchers.IO) { Api.get("/api/me", true).optJSONObject("user") ?: JSONObject() }
            Store.saveMe(me.value)
        }
    }

    val privacy = me.value.optJSONObject("privacy") ?: JSONObject()
    fun level(key: String, fallback: String) = privacy.optText(key).ifBlank { fallback }
    fun keyOf(field: String) =
        when (field) {
            "privPhone" -> "phone"
            "privAvatar" -> "avatar"
            "privMessages" -> "messages"
            "privLastSeen" -> "lastSeen"
            "privGroups" -> "groups"
            "privStatus" -> "status"
            else -> field
        }

    // r77-9 (owner: "toggle switch ... bar bar on off korle auto kaj kore
    // kichu somoy"): rapid flips used to race - two PATCHes in flight could
    // ARRIVE (or answer) out of order and the older one's truth put the
    // switch back by itself. One flight at a time, in tap order - the
    // r76-19 chat-privacy discipline here too.
    val privMutex = remember { kotlinx.coroutines.sync.Mutex() }
    fun savePrivacy(field: String, value: Any) {
        // Optimistic: the row flips at once, the server answer replaces it.
        val next = JSONObject(me.value.toString())
        val p = next.optJSONObject("privacy") ?: JSONObject().also { next.put("privacy", it) }
        p.put(keyOf(field), value)
        me.value = next
        scope.launch {
            privMutex.withLock {
                busy = true
                runCatching {
                    val updated = withContext(Dispatchers.IO) { Api.patch("/api/me", JSONObject().put(field, value)) }
                    me.value = updated.optJSONObject("user") ?: me.value
                    Store.saveMe(me.value)
                }
                busy = false
            }
        }
    }

    Column(
        Modifier
            .fillMaxSize()
            .background(Cream)
            .statusBarsPadding()
            .navigationBarsPadding()
            .verticalScroll(rememberScrollState()),
    ) {
        SubScreenHeader("Privacy", onBack = { nav.popBackStack() }) {
            if (busy) CircularProgressIndicator(color = ActionBlueDeep, strokeWidth = 2.dp, modifier = Modifier.size(16.dp))
        }
        SectionCard {
            SettingRow(Icons.Filled.Call, "My number", privacyLabel(level("phone", "contacts"))) { picker = "privPhone" }
            SettingRow(Icons.Filled.AccountCircle, "Profile picture", privacyLabel(level("avatar", "public"))) { picker = "privAvatar" }
            SettingRow(KpChatMessageVector(), "Messages", privacyLabel(level("messages", "public"))) { picker = "privMessages" }
            SettingRow(Icons.Filled.Schedule, "Last seen", privacyLabel(level("lastSeen", "public"))) { picker = "privLastSeen" }
            SettingRow(Icons.Filled.GroupAdd, "Add to groups", privacyLabel(level("groups", "public"))) { picker = "privGroups" }
            // Owner round 32 (item 20): who can view this account's status updates.
            SettingRow(icon = null, statusGlyph = true, label = "Status updates", value = privacyLabel(level("status", "public"))) { picker = "privStatus" }
        }
        Spacer(Modifier.height(12.dp))
        SectionCard {
            ToggleRow(Icons.Filled.VisibilityOff, "Private profile", privacy.optBoolean("privateProfile", false)) { on ->
                savePrivacy("privateProfile", on)
            }
            // Owner round 32 (item 2): lives under Privacy now (was App) —
            // whether the phone's own sound travels with a shared screen is a
            // privacy choice. Android 10+ only (older systems cannot capture
            // playback, so the row is not offered).
            if (SystemAudioTap.supported) {
                var sysAudio by remember { mutableStateOf(SystemAudioTap.isEnabled(ctx)) }
                ToggleRow(Icons.Filled.VolumeUp, "Share Audio Via Screen Share", sysAudio) { on ->
                    sysAudio = on
                    SystemAudioTap.setEnabled(ctx, on)
                }
            }
            // Owner round 35 (item 3): strength picks like a privacy level
            // above — a row opening the sheet, not an inline segment control.
            // The line below proves the cleaner runs on real calls.
            SettingRow(Icons.Filled.NoiseAware, "Voice isolation on calls", ISO_LEVELS[isoLevel]) { picker = "isoLevel" }
            // Owner round 39 (item 7): the proof line only exists once a
            // call ran — never an instruction sentence in its place.
            VoiceIsolation.diag()?.let { line ->
                Text(line, fontSize = 11.5.sp, color = Muted, maxLines = 1, modifier = Modifier.padding(start = 48.dp, end = 16.dp, bottom = 10.dp))
            }
        }
        Spacer(Modifier.height(12.dp))
        // r76-26 (owner: "onno phone a login korle purono message gulate lock
        // emoji dekhai"): the passphrase-locked key backup — without it a
        // reinstall starts a new identity and the sealed history stays shut.
        SectionCard {
            SettingRow(Icons.Filled.Key, "Message key backup", backupState.value) { keyBackup = true }
        }
        Spacer(Modifier.height(12.dp))
        // Owner round 32 (item 7): the people this account blocked — unblock
        // lives here; Block itself is only in a profile's ⋮ sheet.
        SectionCard {
            SettingRow(Icons.Filled.Block, "Blocklist", "") { nav.navigate("settings/blocklist") }
        }
        Spacer(Modifier.height(32.dp))
    }

    if (keyBackup) KeyBackupSheet(onClose = { keyBackup = false })

    picker?.let { field ->
        // Owner round 35 (item 3): isolation strength picks like a privacy
        // level — same sheet, same rows; a local pref, no server round-trip.
        if (field == "isoLevel") {
            KpSheet(onDismiss = { picker = null }, title = "Voice Isolation On Calls?") {
                ISO_LEVELS.forEachIndexed { i, name ->
                    KpSheetRow(icon = null, label = name, selected = i == isoLevel) {
                        picker = null
                        if (i != isoLevel) {
                            isoLevel = i
                            VoiceIsolation.setLevel(ctx, i)
                        }
                    }
                }
            }
            return@let
        }
        val key = keyOf(field)
        val current = level(key, if (key == "phone") "contacts" else "public")
        // Owner round 31: the picker is a bottom sheet (the status ⋮ pattern),
        // never a centred dialog.
        // Owner round 32 (item 1): every privacy sheet asks the question it
        // answers ("Who Can View Your Number?") instead of echoing the row.
        KpSheet(
            onDismiss = { picker = null },
            title =
                when (field) {
                    "privPhone" -> "Who Can View Your Number?"
                    "privAvatar" -> "Who Can View Your Profile Picture?"
                    "privMessages" -> "Who Can Message You?"
                    "privLastSeen" -> "Who Can See Your Last Seen?"
                    "privStatus" -> "Who Can View Your Status?"
                    else -> "Who Can Add You To Groups?"
                },
        ) {
            PRIVACY_LEVELS.forEach { (lvl, label) ->
                KpSheetRow(icon = null, label = label, selected = lvl == current) {
                    picker = null
                    if (lvl != current) savePrivacy(field, lvl)
                }
            }
        }
    }
}

/* ---------------- Settings › Privacy › Blocklist ---------------- */

/** Owner round 32 (item 7): everyone this account blocked, each with Unblock. */
@Composable
fun BlocklistScreen(nav: NavController) {
    val scope = rememberCoroutineScope()
    var items by remember { mutableStateOf<List<JSONObject>?>(null) }
    var failed by remember { mutableStateOf(false) }
    fun reload() {
        scope.launch {
            runCatching {
                items = withContext(Dispatchers.IO) { Api.get("/api/blocks", true) }.arr("users").objects()
                failed = false
            }.onFailure { failed = items == null }
        }
    }
    LaunchedEffect(Unit) { reload() }
    Column(
        Modifier
            .fillMaxSize()
            .background(Cream)
            .statusBarsPadding()
            .navigationBarsPadding()
            .verticalScroll(rememberScrollState()),
    ) {
        SubScreenHeader("Blocklist", onBack = { nav.popBackStack() })
        val list = items
        when {
            list == null && failed -> Text("Couldn't load.", color = Muted, fontSize = 13.sp, modifier = Modifier.padding(20.dp))
            list == null -> CircularProgressIndicator(color = ActionBlueDeep, strokeWidth = 2.dp, modifier = Modifier.padding(20.dp).size(18.dp))
            list.isEmpty() -> Text("No blocked accounts", color = Muted, fontSize = 13.sp, modifier = Modifier.padding(20.dp))
            else ->
                SectionCard {
                    list.forEach { u ->
                        val id = u.optString("id")
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clickable { nav.navigate("profile/$id") }
                                .padding(start = 16.dp, top = 8.dp, bottom = 8.dp, end = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            KpAvatar(u.optText("displayName"), u.optText("avatarUrl").ifBlank { null }, 40.dp, avatarRef = u.optIso("avatarRef"))
                            Spacer(Modifier.width(12.dp))
                            Column(Modifier.weight(1f)) {
                                Text(u.optText("displayName").ifBlank { "User" }, fontSize = 14.5.sp, fontWeight = FontWeight.Medium, color = Ink, maxLines = 1)
                                val un = u.optText("username")
                                if (un.isNotBlank()) Text("@$un", fontSize = 12.sp, color = Muted, maxLines = 1)
                            }
                            androidx.compose.material3.TextButton(onClick = {
                                items = list.filter { it.optString("id") != id }
                                scope.launch {
                                    runCatching { withContext(Dispatchers.IO) { Api.delete("/api/blocks/$id") } }
                                        .onFailure { reload() }
                                }
                            }) {
                                Text("Unblock", color = Red, fontSize = 13.sp, maxLines = 1)
                            }
                        }
                    }
                }
        }
        Spacer(Modifier.height(32.dp))
    }
}

/* ---------------- Settings › Appearance ---------------- */

@Composable
fun AppearanceSettingsScreen(nav: NavController) {
    var showRingPicker by remember { mutableStateOf(false) }
    // Owner round 21: the Sounds row first asks WHICH tone (notification vs
    // call), then opens the same picker.
    var showSoundType by remember { mutableStateOf(false) }
    var soundKind by remember { mutableStateOf("call") }
    // Owner round 16: fullscreen theme picker.
    var showThemePicker by remember { mutableStateOf(false) }
    // Owner round 18: system back steps BACK one level — an open picker
    // closes first; it must never shoot straight out to the chat list.
    androidx.activity.compose.BackHandler(enabled = showThemePicker || showRingPicker || showSoundType) {
        when {
            showThemePicker -> showThemePicker = false
            showRingPicker -> showRingPicker = false
            else -> showSoundType = false
        }
    }
    Column(
        Modifier
            .fillMaxSize()
            .background(Cream)
            .statusBarsPadding()
            .navigationBarsPadding(),
    ) {
        SubScreenHeader("Appearance", onBack = { nav.popBackStack() })
        SectionCard {
            // Owner round 10 (2026-09-04): his incoming-ringtone pack — the
            // user picks which one rings for calls. Default is the app's
            // ORIGINAL tone again (owner round 13); his "calling ringing"
            // file stays as the caller-side ringback only.
            // Owner round 25: just the section name — the tone names were
            // stacking into a wall of text on the row.
            SettingRow(Icons.Filled.NotificationsActive, "Sounds", "Calls & Notification") { showSoundType = true }
            // Owner round 16: the theme has its own FULLSCREEN picker now
            // (same pattern as the ringtone picker) — this row opens it.
            SettingRow(Icons.Filled.Palette, "Themes", if (KpThemeMode.darkBlue) "Dark Blue" else "Light Cream") {
                showThemePicker = true
            }
        }
    }
    // Owner round 11: FULLSCREEN ringtone picker — tap previews, Save keeps.
    if (showThemePicker) {
        ThemePickerScreen(onClose = { showThemePicker = false })
    }
    if (showSoundType) {
        SoundTypePickerScreen(
            onClose = { showSoundType = false },
            onPick = { kind ->
                // r89-4 (owner r89 #4: "call ringingtone select kore back
                // korle direct appearance a niye jai but sounds screen a
                // thakbar kotha"): the sounds screen STAYS under the ringtone
                // picker - back from the picker returns to Sounds, not to
                // Appearance.
                soundKind = kind
                showRingPicker = true
            },
        )
    }
    if (showRingPicker) {
        RingtonePickerScreen(kind = soundKind, onClose = { showRingPicker = false })
    }
}

/* ---------------- Settings › Devices ---------------- */

@Composable
fun DevicesSettingsScreen(nav: NavController) {
    Column(
        Modifier
            .fillMaxSize()
            .background(Cream)
            .statusBarsPadding()
            .navigationBarsPadding()
            .verticalScroll(rememberScrollState()),
    ) {
        SubScreenHeader("Devices", onBack = { nav.popBackStack() })
        // Owner round 35 (item 6): one card PER device — the section draws
        // its own cards now, no shared wrapper.
        DevicesSection()
        Spacer(Modifier.height(32.dp))
    }
}

/* ---------------- Settings › Permissions ---------------- */

@Composable
fun PermissionsSettingsScreen(nav: NavController) {
    var showBackgroundDelivery by remember { mutableStateOf(false) }
    if (showBackgroundDelivery) BackgroundDeliveryDialog { showBackgroundDelivery = false }
    Column(
        Modifier
            .fillMaxSize()
            .background(Cream)
            .statusBarsPadding()
            .navigationBarsPadding()
            .verticalScroll(rememberScrollState()),
    ) {
        SubScreenHeader("Permissions", onBack = { nav.popBackStack() })
        SectionCard {
            SettingRow(Icons.Filled.NotificationsActive, "Background delivery", "Permissions & battery") { showBackgroundDelivery = true }
            PermissionsSection()
        }
        Spacer(Modifier.height(32.dp))
    }
}

/* ---------------- Settings › App ---------------- */

@Composable
fun AppSettingsScreen(nav: NavController) {
    val haptics = rememberHaptics()
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    Column(
        Modifier
            .fillMaxSize()
            .background(Cream)
            .statusBarsPadding()
            .navigationBarsPadding()
            .verticalScroll(rememberScrollState()),
    ) {
        SubScreenHeader("App", onBack = { nav.popBackStack() })
        SectionCard {
            // Which build am I running? This row ends the "ami ki notun APK
            // install korsi?" confusion — bug reports can quote it directly.
            SettingRow(
                Icons.Filled.Info,
                "App version",
                runCatching {
                    val pi = ctx.packageManager.getPackageInfo(ctx.packageName, 0)
                    "${pi.versionName} (${pi.versionCode})"
                }.getOrDefault("?"),
                clickable = false,
            ) {}
            // Owner round 16: in-app updates — checks the GitHub release and
            // the popup (or "already latest") takes it from there.
            SettingRow(Icons.Filled.SystemUpdate, "Check for updates", if (KpUpdate.checking) "Checking…" else "") {
                scope.launch {
                    withContext(Dispatchers.IO) { KpUpdate.check(ctx) }
                    if (KpUpdate.available == null) {
                        android.widget.Toast.makeText(ctx, "You are on the latest version", android.widget.Toast.LENGTH_SHORT).show()
                    }
                }
            }
            SettingRow(Icons.Filled.Favorite, "About us", "") { nav.navigate("about") }
            // (Owner round 32 item 2: the "Share Audio Via Screen Share"
            // toggle moved to Settings › Privacy.)
            // Owner round 15: crash detection on/off — capture stays until
            // the owner switches it off; off also clears the last report.
            var crashOn by remember { mutableStateOf(KpCrash.isEnabled(ctx)) }
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(start = 16.dp, top = 2.dp, bottom = 2.dp, end = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(Icons.Filled.BugReport, "Crash reports", tint = ActionBlueDeep, modifier = Modifier.size(20.dp))
                Spacer(Modifier.width(12.dp))
                Text("Crash reports", fontSize = 14.5.sp, color = Ink, fontWeight = FontWeight.Medium, modifier = Modifier.weight(1f))
                // r76-23: the owner's animated toggle, app-wide.
                AnimatedToggleSwitch(
                    checked = crashOn,
                    onCheckedChange = { on ->
                        haptics.toggle(on)
                        crashOn = on
                        KpCrash.setEnabled(ctx, on)
                    },
                    modifier = Modifier.scale(0.85f),
                )
            }
        }
        Spacer(Modifier.height(32.dp))
    }
}

/** Owner round 30: the account's devices — this one first, then the rest. */
@Composable
private fun DevicesSection() {
    val ctx = LocalContext.current
    var items by remember { mutableStateOf<List<JSONObject>?>(null) }
    var failed by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        runCatching {
            items = withContext(Dispatchers.IO) { Api.get("/api/auth/devices", true) }.arr("items").objects()
        }.onFailure { failed = true }
    }
    val myDevice = remember { KpPush.deviceId(ctx) }
    val list = items ?: emptyList()
    if (items == null && !failed) {
        Row(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp)
                .clip(RoundedCornerShape(16.dp))
                .background(Card)
                .padding(16.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            CircularProgressIndicator(color = ActionBlueDeep, strokeWidth = 2.dp, modifier = Modifier.size(16.dp))
        }
    } else if (list.isEmpty()) {
        Text(
            if (failed) "Offline" else "No devices",
            color = Muted,
            fontSize = 13.5.sp,
            modifier =
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 14.dp)
                    .clip(RoundedCornerShape(16.dp))
                    .background(Card)
                    .padding(16.dp),
        )
    } else {
        // Owner round 35 (item 6): one card per device, breathing room
        // between them — separation you can see, not a hairline.
        list.forEachIndexed { i, d ->
            val current = d.optBoolean("current") || d.optString("deviceId") == myDevice
            val active = d.optBoolean("active")
            val platform = d.optString("platform").uppercase().ifBlank { "ANDROID" }
            val platformLabel = if (platform == "WEB") "Web" else "Android"
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 14.dp)
                    .padding(top = if (i == 0) 2.dp else 8.dp)
                    .clip(RoundedCornerShape(16.dp))
                    .background(Card)
                    .padding(horizontal = 16.dp, vertical = 11.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(
                    Modifier
                        .size(38.dp)
                        .clip(CircleShape)
                        .background(if (active) ActionBlue.copy(alpha = 0.14f) else Line.copy(alpha = 0.6f)),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        if (platform == "WEB") Icons.Filled.Language else Icons.Filled.PhoneAndroid,
                        null,
                        tint = if (active) ActionBlueDeep else Muted,
                        modifier = Modifier.size(20.dp),
                    )
                }
                Spacer(Modifier.width(14.dp))
                Column(Modifier.weight(1f)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            d.optText("name").ifBlank { "Android" },
                            fontSize = 14.5.sp,
                            color = Ink,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (current) {
                            Spacer(Modifier.width(8.dp))
                            // Owner round 36 (item 8): the badge is a whisper of a whisper.
                            Text(
                                "This device",
                                fontSize = 7.sp,
                                color = ActionBlueInk,
                                modifier =
                                    Modifier
                                        .clip(RoundedCornerShape(4.dp))
                                        .background(ActionBlue)
                                        .padding(horizontal = 3.dp),
                            )
                        }
                    }
                    val ver = d.optText("appVersion")
                    Text(
                        buildString {
                            append(if (active) "Active" else "Signed out")
                            append(" · ")
                            append(platformLabel)
                            append(" · ")
                            append(deviceSeen(d.optText("lastSeenAt")))
                            if (ver.isNotBlank()) append(" · v$ver")
                        },
                        fontSize = 12.5.sp,
                        color = Muted,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    // Owner round 32 item 4: where the device came from + when it
                    // signed in. Rows that predate the columns show only the time.
                    val ip = d.optText("ip")
                    val place = d.optText("place")
                    val signedIn = deviceSeen(d.optText("signedInAt"))
                    Text(
                        buildString {
                            if (ip.isNotBlank()) append(ip)
                            if (place.isNotBlank()) {
                                if (isNotEmpty()) append(" · ")
                                append(place)
                            }
                            if (signedIn != "—") {
                                if (isNotEmpty()) append(" · ")
                                append("Signed in $signedIn")
                            }
                        },
                        fontSize = 12.sp,
                        color = Muted,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

private fun deviceSeen(iso: String): String {
    val t = runCatching { java.time.Instant.parse(iso) }.getOrNull() ?: return "—"
    val z = atDhaka(t)
    val now = dhakaNow()
    val h12 = z.hour % 12
    val hh = if (h12 == 0) 12 else h12
    val time = "$hh:%02d %s".format(z.minute, if (z.hour < 12) "am" else "pm")
    return when {
        z.toLocalDate() == now.toLocalDate() -> time
        z.toLocalDate() == now.toLocalDate().minusDays(1) -> "yes"
        else -> "${z.dayOfMonth} ${z.month.toString().take(3).lowercase()}"
    }
}

/**
 * Owner round 30: every runtime permission the app can ask for, with its
 * live state. The switch asks the system when it can; once the OS stops
 * showing the prompt (or to revoke), it opens this app's settings page.
 */
@Composable
private fun PermissionsSection() {
    val ctx = LocalContext.current
    val perms =
        remember {
            buildList {
                add(Triple("Notifications", Manifest.permission.POST_NOTIFICATIONS, Icons.Filled.NotificationsActive))
                add(Triple("Camera", Manifest.permission.CAMERA, Icons.Filled.Videocam))
                add(Triple("Microphone", Manifest.permission.RECORD_AUDIO, Icons.Filled.Mic))
                add(Triple("Contacts", Manifest.permission.READ_CONTACTS, Icons.Filled.Contacts))
                add(Triple("Phone", Manifest.permission.READ_PHONE_STATE, Icons.Filled.Call))
                add(
                    Triple(
                        "Photos & videos",
                        if (android.os.Build.VERSION.SDK_INT >= 33) Manifest.permission.READ_MEDIA_IMAGES
                        else Manifest.permission.READ_EXTERNAL_STORAGE,
                        Icons.Filled.PermMedia,
                    ),
                )
                add(Triple("Location", Manifest.permission.ACCESS_FINE_LOCATION, Icons.Filled.LocationOn))
                if (android.os.Build.VERSION.SDK_INT >= 31) {
                    add(Triple("Bluetooth", Manifest.permission.BLUETOOTH_CONNECT, Icons.Filled.Bluetooth))
                }
            }
        }
    fun granted(p: String): Boolean {
        // POST_NOTIFICATIONS exists from API 33; below that the channel state is
        // the truth.
        if (p == Manifest.permission.POST_NOTIFICATIONS && android.os.Build.VERSION.SDK_INT < 33) {
            return androidx.core.app.NotificationManagerCompat.from(ctx).areNotificationsEnabled()
        }
        return ContextCompat.checkSelfPermission(ctx, p) == PackageManager.PERMISSION_GRANTED
    }
    // One generation counter re-reads every state after a prompt or a
    // round trip to the system settings page.
    var gen by remember { mutableStateOf(0) }
    val states = remember(gen) { perms.associate { it.second to granted(it.second) } }
    var pending by remember { mutableStateOf<String?>(null) }
    val launcher =
        rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
            val p = pending
            pending = null
            gen++
            // Denied with no prompt shown (permanently denied): the OS
            // settings page is the only place left to change it.
            if (!ok && p != null) {
                val act = ctx as? android.app.Activity
                if (act != null && !androidx.core.app.ActivityCompat.shouldShowRequestPermissionRationale(act, p)) {
                    openAppSettings(ctx)
                }
            }
        }
    // Coming back from the settings page: refresh (the activity is the
    // lifecycle owner; no Compose-lifecycle artifact needed).
    val owner = ctx as? androidx.lifecycle.LifecycleOwner
    androidx.compose.runtime.DisposableEffect(owner) {
        val obs =
            androidx.lifecycle.LifecycleEventObserver { _, e ->
                if (e == androidx.lifecycle.Lifecycle.Event.ON_RESUME) gen++
            }
        owner?.lifecycle?.addObserver(obs)
        onDispose { owner?.lifecycle?.removeObserver(obs) }
    }
    perms.forEach { (label, perm, icon) ->
        val on = states[perm] == true
        ToggleRow(icon, label, on) { want ->
            if (want && !on) {
                if (perm == Manifest.permission.POST_NOTIFICATIONS && android.os.Build.VERSION.SDK_INT < 33) {
                    openAppSettings(ctx)
                } else {
                    pending = perm
                    launcher.launch(perm)
                }
            } else {
                // Revoking is only possible from the system page.
                openAppSettings(ctx)
            }
        }
    }
    // Owner round 32 (item 9): Android 14+ turned USE_FULL_SCREEN_INTENT into
    // a special access that a sideloaded app may not hold by default. Without
    // it the incoming-call card cannot take the screen over (it stays a
    // heads-up while the phone is locked / another app is in front) — one of
    // the "call screen ashe na" cases. Same row style as the permissions above;
    // the toggle deep-links to the system page for this app (both directions).
    if (android.os.Build.VERSION.SDK_INT >= 34) {
        val fsi =
            remember(gen) {
                runCatching {
                    (ctx.getSystemService(android.content.Context.NOTIFICATION_SERVICE) as android.app.NotificationManager)
                        .canUseFullScreenIntent()
                }.getOrDefault(true)
            }
        ToggleRow(Icons.Filled.Call, "Full-screen calls", fsi) {
            runCatching {
                ctx.startActivity(
                    android.content.Intent(
                        android.provider.Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT,
                        android.net.Uri.parse("package:${ctx.packageName}"),
                    ).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK),
                )
            }.onFailure { openAppSettings(ctx) }
        }
    }
    Spacer(Modifier.height(6.dp))
}

private fun openAppSettings(ctx: android.content.Context) {
    runCatching {
        ctx.startActivity(
            android.content.Intent(
                android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                android.net.Uri.parse("package:${ctx.packageName}"),
            ).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK),
        )
    }
}

/**
 * Owner round 11 (2026-09-05): fullscreen incoming-ringtone picker.
 * Tap a ringtone = select + instant preview; SAVE keeps the choice; the
 * device's own audio files can be picked as a CUSTOM ringtone.
 */
/**
 * Owner round 16: the FULLSCREEN app-theme picker — same pattern as the
 * ringtone picker. Tap a theme to apply + save instantly.
 */
@Composable
fun ThemePickerScreen(onClose: () -> Unit) {
    val haptics = rememberHaptics()
    val ctx = androidx.compose.ui.platform.LocalContext.current
    Column(
        Modifier
            .fillMaxSize()
            .background(Cream)
            .statusBarsPadding()
            .navigationBarsPadding(),
    ) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = onClose) {
                Icon(Icons.AutoMirrored.Filled.KeyboardArrowLeft, "Back", tint = Ink, modifier = Modifier.size(26.dp))
            }
            Column {
                Text("App theme", color = Ink, fontSize = 19.sp, fontWeight = FontWeight.SemiBold)
                Text("Applies instantly, everywhere", color = Muted, fontSize = 12.sp)
            }
        }
        data class Opt(val dark: Boolean, val label: String, val note: String, val swatch: androidx.compose.ui.graphics.Color)
        listOf(
            // Owner round 17: exact theme colours — the deep dark-blue and
            // the light cream the app actually paints.
            Opt(true, "Dark Blue", "The signature deep-blue night theme", androidx.compose.ui.graphics.Color(0xFF0D1524)),
            Opt(false, "Light Cream", "Soft warm light theme", androidx.compose.ui.graphics.Color(0xFFF7F6F4)),
        ).forEach { o ->
            val selected = KpThemeMode.darkBlue == o.dark
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 14.dp, vertical = 5.dp)
                    .clip(RoundedCornerShape(16.dp))
                    .background(if (selected) ChipSelected else Card)
                    .border(1.dp, if (selected) ActionBlue else Line, RoundedCornerShape(16.dp))
                    .clickable {
                        if (!selected) {
                            haptics.confirm()
                            KpThemeMode.set(ctx, o.dark)
                            onClose()
                            (ctx as? android.app.Activity)?.recreate()
                        } else {
                            onClose()
                        }
                    }
                    .padding(14.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(
                    Modifier
                        .size(44.dp)
                        .clip(CircleShape)
                        .background(o.swatch)
                        .border(2.dp, if (selected) ActionBlueDeep else Line, CircleShape),
                )
                Spacer(Modifier.width(14.dp))
                Column(Modifier.weight(1f)) {
                    Text(o.label, color = Ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                    Text(o.note, color = Muted, fontSize = 12.sp)
                }
                if (selected) {
                    Icon(Icons.Filled.Check, "Selected", tint = ActionBlueDeep, modifier = Modifier.size(20.dp))
                }
            }
        }
    }
}

@Composable
fun RingtonePickerScreen(kind: String = "call", onClose: () -> Unit) {
    val haptics = rememberHaptics()
    val ctx = androidx.compose.ui.platform.LocalContext.current
    val isNotif = kind == "notif"
    val savedCustom = if (isNotif) null else SoundPrefs.customRingPath(ctx)
    var selRes by remember {
        mutableStateOf(
            if (isNotif) SoundPrefs.notifRes[SoundPrefs.notifIndex(ctx)]
            else if (savedCustom == null) SoundPrefs.ringRes[SoundPrefs.ringIndex(ctx)] else -1,
        )
    }
    var selCustom by remember { mutableStateOf(savedCustom) }
    var playingRes by remember { mutableStateOf(-2) } // -2 none, -1 custom
    var player by remember { mutableStateOf<android.media.MediaPlayer?>(null) }

    fun stopPreview() {
        runCatching { player?.stop() }
        runCatching { player?.release() }
        player = null
    }

    // Owner round 13e: leaving the screen by ANY path (system back included)
    // stops the preview — it used to keep playing after exit.
    androidx.compose.runtime.DisposableEffect(Unit) {
        onDispose { stopPreview() }
    }

    fun preview(res: Int, customPath: String?) {
        stopPreview()
        playingRes = res
        player = runCatching {
            val mp = android.media.MediaPlayer()
            mp.setAudioAttributes(
                android.media.AudioAttributes.Builder()
                    .setUsage(android.media.AudioAttributes.USAGE_MEDIA)
                    .build(),
            )
            if (customPath != null) mp.setDataSource(customPath)
            else {
                val afd = ctx.resources.openRawResourceFd(res)
                mp.setDataSource(afd.fileDescriptor, afd.startOffset, afd.length)
                afd.close()
            }
            mp.setOnCompletionListener {
                it.release()
                if (playingRes == res) playingRes = -2
            }
            mp.prepare()
            mp.start()
            mp
        }.getOrNull()
    }

    val customPicker =
        rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
            if (uri != null) {
                runCatching {
                    val dir = java.io.File(ctx.filesDir, "ringtones").apply { mkdirs() }
                    dir.listFiles()?.forEach { it.delete() }
                    val mime = ctx.contentResolver.getType(uri)
                    val ext =
                        when {
                            mime?.contains("mpeg") == true || mime?.contains("mp3") == true -> ".mp3"
                            mime?.contains("ogg") == true -> ".ogg"
                            mime?.contains("wav") == true -> ".wav"
                            mime?.contains("flac") == true -> ".flac"
                            else -> ".mp3"
                        }
                    val f = java.io.File(dir, "custom$ext")
                    ctx.contentResolver.openInputStream(uri)?.use { input ->
                        f.outputStream().use { input.copyTo(it) }
                    }
                    selCustom = f.absolutePath
                    selRes = -1
                    preview(-1, f.absolutePath)
                }
            }
        }

    Column(
        Modifier
            .fillMaxSize()
            .background(Cream)
            .statusBarsPadding()
            .navigationBarsPadding(),
    ) {
        // header
        Row(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 4.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            androidx.compose.material3.IconButton(onClick = { stopPreview(); onClose() }) {
                Icon(Icons.AutoMirrored.Filled.KeyboardArrowLeft, "Back", tint = Ink, modifier = Modifier.size(26.dp))
            }
            Column {
                Text(
                    if (isNotif) "Notification ringtone" else "Call ringtone",
                    fontSize = 17.sp, fontWeight = FontWeight.SemiBold, color = Ink,
                )
                Text("Tap to preview · Save to keep", fontSize = 11.5.sp, color = Muted)
            }
        }

        Column(
            Modifier
                .weight(1f)
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 10.dp),
        ) {
            val names = if (isNotif) SoundPrefs.notifNames else SoundPrefs.ringNames.toList()
            val resList = if (isNotif) SoundPrefs.notifRes.toList() else SoundPrefs.ringRes.toList()
            names.forEachIndexed { idx, name ->
                val res = resList[idx]
                // Owner round 13: compact rows — tighter padding, smaller type.
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(vertical = 1.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .background(if (selRes == res) ChipSelected else Card)
                        .clickable {
                            haptics.tap()
                            selRes = res
                            selCustom = null
                            preview(res, null)
                        }
                        .padding(horizontal = 10.dp, vertical = 7.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(
                        if (playingRes == res) Icons.Filled.PlayArrow else Icons.Filled.NotificationsActive,
                        null,
                        tint = ActionBlueDeep,
                        modifier = Modifier.size(16.dp),
                    )
                    Spacer(Modifier.width(8.dp))
                    Text(
                        name,
                        fontSize = 14.5.sp,
                        color = Ink,
                        fontWeight = if (selRes == res) FontWeight.SemiBold else FontWeight.Normal,
                        modifier = Modifier.weight(1f),
                    )
                    if (selRes == res) {
                        Icon(Icons.Filled.Done, null, tint = ActionBlueDeep, modifier = Modifier.size(18.dp))
                    }
                }
            }
            // Custom ringtone row
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(vertical = 2.dp)
                    .clip(RoundedCornerShape(14.dp))
                    .background(if (selCustom != null) ChipSelected else Card)
                    .clickable { customPicker.launch(arrayOf("audio/*")) }
                    .padding(horizontal = 14.dp, vertical = 13.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(Icons.Filled.LibraryMusic, null, tint = ActionBlueDeep, modifier = Modifier.size(20.dp))
                Spacer(Modifier.width(12.dp))
                Column(Modifier.weight(1f)) {
                    Text(
                        if (selCustom != null) "Custom · ${java.io.File(selCustom!!).nameWithoutExtension}" else "Custom ringtone",
                        fontSize = 14.5.sp,
                        color = Ink,
                        fontWeight = if (selCustom != null) FontWeight.SemiBold else FontWeight.Normal,
                    )
                    Text("Pick any audio from this phone", fontSize = 11.sp, color = Muted)
                }
                if (selCustom != null) {
                    Icon(Icons.Filled.Done, null, tint = ActionBlueDeep, modifier = Modifier.size(18.dp))
                }
            }
            Spacer(Modifier.height(8.dp))
        }

        // SAVE
        Row(
            Modifier
                .fillMaxWidth()
                .padding(10.dp)
                .clip(RoundedCornerShape(10.dp))
                // Owner round 20: Save is BLUE in dark-blue mode.
                .background(ActionBlue)
                .clickable {
                    haptics.confirm()
                    if (isNotif) {
                        if (selRes >= 0) SoundPrefs.setNotifIndex(ctx, SoundPrefs.notifRes.indexOf(selRes))
                    } else {
                        if (selCustom != null) SoundPrefs.setCustomRing(ctx, selCustom!!)
                        else if (selRes >= 0) SoundPrefs.setRingIndex(ctx, SoundPrefs.ringRes.indexOf(selRes))
                    }
                    stopPreview()
                    onClose()
                }
                .padding(vertical = 8.dp),
            horizontalArrangement = Arrangement.Center,
        ) {
            Text("Save", color = Color.White, fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold)
        }
    }
}


/** Owner round 21: Settings > Sounds first asks WHICH tone kind, then opens
 *  the shared picker (preview on tap, Save keeps, stops on exit). */
@Composable
fun SoundTypePickerScreen(onClose: () -> Unit, onPick: (String) -> Unit) {
    val haptics = rememberHaptics()
    val ctx = androidx.compose.ui.platform.LocalContext.current
    Column(
        Modifier
            .fillMaxSize()
            .background(Cream)
            .statusBarsPadding()
            .navigationBarsPadding(),
    ) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            androidx.compose.material3.IconButton(onClick = onClose) {
                Icon(Icons.AutoMirrored.Filled.KeyboardArrowLeft, "Back", tint = Ink, modifier = Modifier.size(26.dp))
            }
            Column {
                Text("Sounds", fontSize = 17.sp, fontWeight = FontWeight.SemiBold, color = Ink)
                Text("Pick which tone to change", fontSize = 11.5.sp, color = Muted)
            }
        }
        @Composable
        fun TypeRow(icon: ImageVector, title: String, value: String, pick: () -> Unit) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 4.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(Card)
                    .clickable { haptics.tap(); pick() }
                    .padding(horizontal = 12.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(icon, null, tint = ActionBlueDeep, modifier = Modifier.size(22.dp))
                Spacer(Modifier.width(12.dp))
                Column(Modifier.weight(1f)) {
                    Text(title, fontSize = 14.5.sp, color = Ink, fontWeight = FontWeight.Medium)
                    Text(value, fontSize = 12.sp, color = Muted)
                }
                Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, tint = Muted, modifier = Modifier.size(20.dp))
            }
        }
        TypeRow(
            Icons.Filled.NotificationsActive,
            "Notification ringtone",
            SoundPrefs.notifLabel(ctx), // Owner round 26: no plays-for text
        ) { onPick("notif") }
        TypeRow(
            Icons.Filled.Call,
            "Call ringtone",
            SoundPrefs.currentLabel(ctx),
        ) { onPick("call") }
    }
}

/* ------------------------------------------------------------------ */
/* Owner round 22: every profile field edits on its OWN screen.        */
/* ------------------------------------------------------------------ */

@Composable
private fun EditFieldScaffold(title: String, hint: String, nav: NavController, content: @Composable () -> Unit) {
    Column(
        Modifier
            .fillMaxSize()
            .background(Cream)
            .statusBarsPadding()
            .navigationBarsPadding(),
    ) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            androidx.compose.material3.IconButton(onClick = { nav.popBackStack() }) {
                Icon(Icons.AutoMirrored.Filled.KeyboardArrowLeft, "Back", tint = Ink, modifier = Modifier.size(26.dp))
            }
            Column {
                Text(title, fontSize = 17.sp, fontWeight = FontWeight.SemiBold, color = Ink)
                Text(hint, fontSize = 11.5.sp, color = Muted)
            }
        }
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(16.dp)) {
            content()
        }
    }
}

@Composable
private fun EditSaveButton(text: String, enabled: Boolean, busy: Boolean, onClick: () -> Unit) {
    if (KpThemeMode.darkBlue) {
        ActionBtn(text, Modifier.fillMaxWidth().padding(top = 18.dp), enabled && !busy, onClick)
    } else {
        GoldBtn(text, Modifier.fillMaxWidth().padding(top = 18.dp), enabled && !busy, onClick)
    }
}

/** NAME: first + last, saved as the display name. */
@Composable
fun EditNameScreen(nav: NavController) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val full = Store.me?.optText("displayName") ?: ""
    var first by remember { mutableStateOf(full.substringBefore(' ').trim()) }
    var last by remember { mutableStateOf(full.substringAfter(' ', "").trim()) }
    var busy by remember { mutableStateOf(false) }
    var err by remember { mutableStateOf("") }
    EditFieldScaffold("Name", "First and last name", nav) {
        // Owner round 32 (item 24): compact pills, hint inside.
        KpInputField(first, { first = it.take(40); err = "" }, placeholder = "First name")
        Spacer(Modifier.height(10.dp))
        KpInputField(last, { last = it.take(40); err = "" }, placeholder = "Last name")
        if (err.isNotBlank()) Text(err, color = Red, fontSize = 12.sp, modifier = Modifier.padding(top = 8.dp))
        EditSaveButton(
            "Save",
            first.isNotBlank(),
            busy,
        ) {
            scope.launch {
                busy = true
                try {
                    val updated = withContext(Dispatchers.IO) {
                        Api.patch("/api/me", JSONObject().put("displayName", (first.trim() + " " + last.trim()).trim()))
                    }
                    Store.saveMe(updated.optJSONObject("user") ?: JSONObject())
                    nav.popBackStack()
                } catch (e: Exception) {
                    err = e.message ?: "Could not save."
                } finally {
                    busy = false
                }
            }
        }
    }
}

/** USERNAME: live availability check with a tick when free. */
@Composable
fun EditUsernameScreen(nav: NavController) {
    val haptics = rememberHaptics()
    val scope = rememberCoroutineScope()
    var value by remember { mutableStateOf(Store.me?.optText("username") ?: "") }
    var busy by remember { mutableStateOf(false) }
    var checking by remember { mutableStateOf(false) }
    var available by remember { mutableStateOf<Boolean?>(null) }
    var err by remember { mutableStateOf("") }
    // Owner round 25: LIVE availability — typing checks by itself (debounced),
    // the BORDER goes green when free / red when taken, and the only extra
    // text is the red "not available" line. No buttons, no hints.
    LaunchedEffect(value) {
        val v = value.trim()
        if (v == (Store.me?.optText("username") ?: "")) {
            available = null; checking = false; return@LaunchedEffect
        }
        if (!Regex("^[a-z0-9_]{3,30}$").matches(v)) {
            available = false; checking = false; return@LaunchedEffect
        }
        checking = true
        kotlinx.coroutines.delay(500)
        try {
            val res = withContext(Dispatchers.IO) { Api.get("/api/users/username-available?u=${android.net.Uri.encode(v)}") }
            available = res.optBoolean("available")
            // Owner round 32 (item 40): the verdict buzzes — free taps, taken rejects.
            if (available == true) haptics.tap() else haptics.reject()
        } catch (_: Exception) {
            available = null
        } finally {
            checking = false
        }
    }
    val borderColor = when {
        checking -> Muted
        available == true -> Color(0xFF16A34A)
        available == false -> Red
        else -> Muted
    }
    EditFieldScaffold("Username", "", nav) {
        // Owner round 32 (item 24): compact pill; the live-check colour is
        // the border (focusedBorderColor = borderColor in spirit — green /
        // red / muted), hint inside.
        KpInputField(
            value,
            { value = it.trim().lowercase().take(30); err = "" },
            placeholder = "Username",
            borderColor = borderColor,
        )
        if (available == false && value.isNotBlank() && value != (Store.me?.optText("username") ?: "")) {
            Text("this username not available", color = Red, fontSize = 12.sp, modifier = Modifier.padding(top = 8.dp))
        }
        EditSaveButton("Save", available == true, busy) {
            scope.launch {
                busy = true
                try {
                    val updated = withContext(Dispatchers.IO) {
                        Api.patch("/api/me", JSONObject().put("username", value.trim().lowercase()))
                    }
                    Store.saveMe(updated.optJSONObject("user") ?: JSONObject())
                    nav.popBackStack()
                } catch (e: Exception) {
                    err = e.message ?: "Could not save."
                } finally {
                    busy = false
                }
            }
        }
    }
}

/** ABOUT: multiline, max 150 characters. */
@Composable
fun EditAboutScreen(nav: NavController) {
    val scope = rememberCoroutineScope()
    var value by remember { mutableStateOf(Store.me?.optText("about") ?: "") }
    var busy by remember { mutableStateOf(false) }
    var err by remember { mutableStateOf("") }
    EditFieldScaffold("About", "Up to 150 characters", nav) {
        OutlinedTextField(
            value = value,
            onValueChange = { value = it.take(150); err = "" },
            label = { Text("About") },
            colors = OutlinedTextFieldDefaults.colors(focusedBorderColor = ActionBlue, cursorColor = ActionBlue, focusedLabelColor = ActionBlue),
            shape = RoundedCornerShape(14.dp),
            modifier = Modifier.fillMaxWidth().heightIn(min = 120.dp),
        )
        Text("${value.length}/150", fontSize = 11.sp, color = Muted, modifier = Modifier.padding(top = 4.dp))
        if (err.isNotBlank()) Text(err, color = Red, fontSize = 12.sp, modifier = Modifier.padding(top = 8.dp))
        EditSaveButton("Save", true, busy) {
            scope.launch {
                busy = true
                try {
                    val updated = withContext(Dispatchers.IO) {
                        Api.patch("/api/me", JSONObject().put("about", value.trim()))
                    }
                    Store.saveMe(updated.optJSONObject("user") ?: JSONObject())
                    nav.popBackStack()
                } catch (e: Exception) {
                    err = e.message ?: "Could not save."
                } finally {
                    busy = false
                }
            }
        }
    }
}

/** PHONE: new number -> SIM verify (the new SIM must be in this phone). */
@Composable
fun EditPhoneScreen(nav: NavController) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    // Round 24: exactly like the login screen — pick the country (flag +
    // dial code chip), type only the national number.
    var country by remember { mutableStateOf(DEFAULT_COUNTRY) }
    var showCountries by remember { mutableStateOf(false) }
    var value by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var err by remember { mutableStateOf("") }
    if (showCountries) {
        CountryPickerSheet(
            current = country,
            onPick = {
                country = it
                showCountries = false
            },
            onDismiss = { showCountries = false },
        )
    }
    EditFieldScaffold("Phone number", "The new SIM must be in this phone", nav) {
        PhoneField(
            phone = value,
            onPhone = { value = it; err = "" },
            country = country,
            onPickCountry = { showCountries = true },
            imeAction = ImeAction.Done,
            onDone = {},
        )
        if (err.isNotBlank()) Text(err, color = Red, fontSize = 12.sp, modifier = Modifier.padding(top = 8.dp))
        Text(
            "Verification reads the SIM in this phone and matches it to the number — like login.",
            fontSize = 11.5.sp, color = Muted, modifier = Modifier.padding(top = 8.dp),
        )
        EditSaveButton("Verify and change", true, busy) {
            scope.launch {
                busy = true
                try {
                    val e164 = buildE164(country, value)
                    if (e164 == null) {
                        err =
                            if (country.iso == "BD") {
                                "Enter a valid Bangladeshi mobile number, e.g. 1792929202."
                            } else {
                                "Enter a valid phone number."
                            }
                    } else {
                        val sim = withContext(Dispatchers.IO) { PhoneVerifier.verify(ctx, e164).wire() }
                        val updated = withContext(Dispatchers.IO) {
                            Api.post("/api/auth/phone/change", JSONObject().put("phone", e164).put("sim", sim))
                        }
                        Store.saveMe(updated.optJSONObject("user") ?: JSONObject())
                        nav.popBackStack()
                    }
                } catch (e: Exception) {
                    err = e.message ?: "Could not change the number."
                } finally {
                    busy = false
                }
            }
        }
    }
}
