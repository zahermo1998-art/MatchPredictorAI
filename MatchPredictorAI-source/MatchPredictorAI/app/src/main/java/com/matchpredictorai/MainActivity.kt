package com.matchpredictorai

import android.app.Activity
import android.os.Bundle
import android.graphics.Typeface
import android.view.Gravity
import android.widget.*
import android.graphics.Color
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

class MainActivity : Activity() {
    private lateinit var output: TextView
    private val apiUrl = "https://matchpredictorai.onrender.com/api/daily"

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(24, 28, 24, 24)
            setBackgroundColor(Color.rgb(247, 248, 250))
        }
        val title = TextView(this).apply {
            text = "محلل المباريات اليومي"
            textSize = 24f
            setTypeface(null, Typeface.BOLD)
            gravity = Gravity.CENTER
            setTextColor(Color.rgb(20, 35, 60))
        }
        val refresh = Button(this).apply {
            text = "تحديث مباريات اليوم"
            setOnClickListener { loadMatches() }
        }
        output = TextView(this).apply {
            text = "اضغط تحديث لعرض مباريات اليوم والترشيحات"
            textSize = 16f
            setTextColor(Color.DKGRAY)
            setPadding(4, 24, 4, 4)
        }
        val scroll = ScrollView(this).apply { addView(output) }
        root.addView(title)
        root.addView(refresh)
        root.addView(scroll, LinearLayout.LayoutParams(-1, 0, 1f))
        setContentView(root)
        loadMatches()
    }

    private fun loadMatches() {
        output.text = "جاري تحميل المباريات..."
        thread {
            val result = try {
                val connection = (URL(apiUrl).openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    connectTimeout = 20000
                    readTimeout = 20000
                }
                val stream = if (connection.responseCode in 200..299) connection.inputStream else connection.errorStream
                val body = stream.bufferedReader().use { it.readText() }
                connection.disconnect()
                body
            } catch (e: Exception) {
                "تعذر تحميل البيانات: ${e.message}"
            }
            runOnUiThread { output.text = result }
        }
    }
}
