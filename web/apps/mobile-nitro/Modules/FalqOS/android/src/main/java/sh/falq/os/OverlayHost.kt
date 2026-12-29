package sh.falq.os

import android.animation.ValueAnimator
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowManager
import android.view.animation.DecelerateInterpolator
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.abs

/**
 * Floating edge-docked capsule & expandable Mode launcher card rendered via
 * `WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY`.
 */
object OverlayHost {
  private val mainHandler = Handler(Looper.getMainLooper())
  private val visible = AtomicBoolean(false)

  private var windowManager: WindowManager? = null
  private var rootView: View? = null
  private var layoutParams: WindowManager.LayoutParams? = null
  private var snapAnimator: ValueAnimator? = null

  @Volatile private var currentModeId: String = "default"
  @Volatile private var currentLabel: String = "Falq"
  @Volatile private var isExpanded: Boolean = false

  fun canDrawOverlays(context: Context): Boolean = Settings.canDrawOverlays(context)

  fun openOverlaySettings(context: Context) {
    val intent =
      Intent(
        Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
        Uri.parse("package:${context.packageName}"),
      ).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
    runCatching { context.startActivity(intent) }
  }

  fun isVisible(): Boolean = visible.get()

  fun show(
    context: Context,
    modeId: String = "default",
    label: String = "Falq",
    expanded: Boolean = false,
  ): Boolean {
    val appCtx = context.applicationContext
    if (!canDrawOverlays(appCtx)) return false

    currentModeId = modeId.trim().ifEmpty { "default" }
    currentLabel = label.trim().ifEmpty { "Falq" }
    isExpanded = expanded

    mainHandler.post {
      attachOrRebuildLocked(appCtx)
    }
    visible.set(true)
    return true
  }

  fun setExpanded(context: Context, expanded: Boolean): Boolean {
    if (!visible.get()) return false
    isExpanded = expanded
    val appCtx = context.applicationContext
    mainHandler.post {
      if (visible.get()) {
        attachOrRebuildLocked(appCtx)
      }
    }
    return true
  }

  fun hide() {
    visible.set(false)
    mainHandler.post {
      detachLocked()
    }
  }

  fun launchMode(context: Context, modeId: String) {
    val cleanId = modeId.trim().ifEmpty { "default" }
    val intent =
      Intent(Intent.ACTION_VIEW, Uri.parse("falq://mode/${Uri.encode(cleanId)}")).apply {
        setPackage(context.packageName)
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
      }
    runCatching { context.startActivity(intent) }
  }

  private fun attachOrRebuildLocked(context: Context) {
    val wm = context.getSystemService(Context.WINDOW_SERVICE) as? WindowManager ?: return
    val prevParams = layoutParams
    detachLocked()

    val density = context.resources.displayMetrics.density
    val screenWidth = context.resources.displayMetrics.widthPixels
    val screenHeight = context.resources.displayMetrics.heightPixels

    val params =
      WindowManager.LayoutParams(
        WindowManager.LayoutParams.WRAP_CONTENT,
        WindowManager.LayoutParams.WRAP_CONTENT,
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
          @Suppress("DEPRECATION")
          WindowManager.LayoutParams.TYPE_PHONE
        },
        WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
          WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
        PixelFormat.TRANSLUCENT,
      ).apply {
        gravity = Gravity.TOP or Gravity.START
        x = prevParams?.x ?: (screenWidth - (72 * density).toInt())
        y = prevParams?.y ?: (screenHeight / 3)
      }

    val container =
      if (isExpanded) {
        buildExpandedCard(context, density)
      } else {
        buildCapsule(context, density)
      }

    attachDragAndEdgeSnap(context, wm, container, params)

    val added =
      runCatching {
        wm.addView(container, params)
        true
      }.getOrDefault(false)

    if (added) {
      windowManager = wm
      rootView = container
      layoutParams = params
      visible.set(true)
    } else {
      visible.set(false)
    }
  }

  private fun detachLocked() {
    snapAnimator?.cancel()
    snapAnimator = null
    val view = rootView
    val wm = windowManager
    if (view != null && wm != null) {
      runCatching { wm.removeViewImmediate(view) }
    }
    rootView = null
    windowManager = null
  }

  private fun buildCapsule(context: Context, density: Float): View {
    val padH = (14 * density).toInt()
    val padV = (10 * density).toInt()

    val background =
      GradientDrawable().apply {
        shape = GradientDrawable.RECTANGLE
        cornerRadius = 24f * density
        setColor(Color.argb(235, 18, 20, 26))
        setStroke((1 * density).toInt().coerceAtLeast(1), Color.argb(90, 255, 255, 255))
      }

    val title =
      TextView(context).apply {
        text = currentLabel
        setTextColor(Color.WHITE)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
        typeface = Typeface.DEFAULT_BOLD
        maxLines = 1
      }

    return FrameLayout(context).apply {
      this.background = background
      elevation = 10f * density
      setPadding(padH, padV, padH, padV)
      addView(title)
    }
  }

  private fun buildExpandedCard(context: Context, density: Float): View {
    val pad = (14 * density).toInt()
    val gap = (8 * density).toInt()

    val cardBg =
      GradientDrawable().apply {
        shape = GradientDrawable.RECTANGLE
        cornerRadius = 18f * density
        setColor(Color.argb(245, 18, 20, 26))
        setStroke((1 * density).toInt().coerceAtLeast(1), Color.argb(100, 255, 255, 255))
      }

    val header =
      TextView(context).apply {
        text = currentLabel
        setTextColor(Color.WHITE)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
        typeface = Typeface.DEFAULT_BOLD
      }

    val modeSubtitle =
      TextView(context).apply {
        text = "falq://mode/$currentModeId"
        setTextColor(Color.argb(180, 200, 210, 225))
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
      }

    val buttonRow =
      LinearLayout(context).apply {
        orientation = LinearLayout.HORIZONTAL
      }

    val openBtn =
      makeActionChip(context, density, "Open", Color.rgb(59, 130, 246)).apply {
        setOnClickListener {
          launchMode(context, currentModeId)
        }
      }

    val collapseBtn =
      makeActionChip(context, density, "Dock", Color.argb(60, 255, 255, 255)).apply {
        setOnClickListener {
          setExpanded(context, false)
        }
      }

    val closeBtn =
      makeActionChip(context, density, "Close", Color.argb(60, 239, 68, 68)).apply {
        setOnClickListener {
          hide()
        }
      }

    val chipLp =
      LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.WRAP_CONTENT,
        LinearLayout.LayoutParams.WRAP_CONTENT,
      ).apply { marginEnd = gap }

    buttonRow.addView(openBtn, chipLp)
    buttonRow.addView(collapseBtn, chipLp)
    buttonRow.addView(closeBtn)

    return LinearLayout(context).apply {
      orientation = LinearLayout.VERTICAL
      background = cardBg
      elevation = 14f * density
      setPadding(pad, pad, pad, pad)
      addView(header)
      addView(
        modeSubtitle,
        LinearLayout.LayoutParams(
          LinearLayout.LayoutParams.WRAP_CONTENT,
          LinearLayout.LayoutParams.WRAP_CONTENT,
        ).apply {
          topMargin = (2 * density).toInt()
          bottomMargin = (10 * density).toInt()
        },
      )
      addView(buttonRow)
    }
  }

  private fun makeActionChip(
    context: Context,
    density: Float,
    label: String,
    bgColor: Int,
  ): TextView {
    val bg =
      GradientDrawable().apply {
        shape = GradientDrawable.RECTANGLE
        cornerRadius = 12f * density
        setColor(bgColor)
      }
    val padH = (12 * density).toInt()
    val padV = (6 * density).toInt()
    return TextView(context).apply {
      text = label
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
      typeface = Typeface.DEFAULT_BOLD
      background = bg
      setPadding(padH, padV, padH, padV)
    }
  }

  private fun attachDragAndEdgeSnap(
    context: Context,
    wm: WindowManager,
    view: View,
    params: WindowManager.LayoutParams,
  ) {
    val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
    val marginPx = (8 * context.resources.displayMetrics.density).toInt()
    var initialX = 0
    var initialY = 0
    var downRawX = 0f
    var downRawY = 0f
    var dragged = false

    view.setOnTouchListener { v, event ->
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          snapAnimator?.cancel()
          initialX = params.x
          initialY = params.y
          downRawX = event.rawX
          downRawY = event.rawY
          dragged = false
          true
        }

        MotionEvent.ACTION_MOVE -> {
          val dx = (event.rawX - downRawX).toInt()
          val dy = (event.rawY - downRawY).toInt()
          if (!dragged && (abs(dx) > touchSlop || abs(dy) > touchSlop)) {
            dragged = true
          }
          if (dragged) {
            val metrics = context.resources.displayMetrics
            val maxX = (metrics.widthPixels - v.width).coerceAtLeast(0)
            val maxY = (metrics.heightPixels - v.height).coerceAtLeast(0)
            params.x = (initialX + dx).coerceIn(0, maxX)
            params.y = (initialY + dy).coerceIn(0, maxY)
            runCatching { wm.updateViewLayout(v, params) }
          }
          true
        }

        MotionEvent.ACTION_UP -> {
          if (!dragged) {
            if (isExpanded) {
              launchMode(context, currentModeId)
            } else {
              setExpanded(context, true)
            }
          } else {
            val screenWidth = context.resources.displayMetrics.widthPixels
            val centerX = params.x + v.width / 2
            val targetX =
              if (centerX < screenWidth / 2) {
                marginPx
              } else {
                (screenWidth - v.width - marginPx).coerceAtLeast(marginPx)
              }
            snapAnimator =
              ValueAnimator.ofInt(params.x, targetX).apply {
                duration = 200L
                interpolator = DecelerateInterpolator()
                addUpdateListener { anim ->
                  params.x = anim.animatedValue as Int
                  if (rootView === v) {
                    runCatching { wm.updateViewLayout(v, params) }
                  }
                }
                start()
              }
          }
          true
        }

        else -> false
      }
    }
  }
}
