package com.matchpredictorai

import android.os.Bundle
import android.widget.*
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

class MainActivity : AppCompatActivity() {
    // بعد نشر الخدمة على Render استبدل هذا العنوان بعنوانك الحقيقي.
    private val BASE_URL = "https://YOUR-RENDER-SERVICE.onrender.com/"
    private lateinit var content: LinearLayout

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(28, 36, 28, 24) }
        root.setBackgroundColor(0xFF101820.toInt())
        val title = TextView(this).apply { text = "Match Predictor AI"; textSize = 25f; setTextColor(0xFFFFFFFF.toInt()) }
        val refresh = Button(this).apply { text = "تحديث المباريات"; setOnClickListener { loadMatches() } }
        content = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        val scroll = ScrollView(this).apply { addView(content) }
        root.addView(title); root.addView(refresh); root.addView(scroll)
        setContentView(root)
        loadMatches()
    }

    private fun loadMatches() {
        content.removeAllViews()
        addLine("جاري تحميل مباريات اليوم...")
        thread {
            try {
                val connection = (URL(BASE_URL + "api/daily").openConnection() as HttpURLConnection)
                connection.connectTimeout = 15000; connection.readTimeout = 20000
                val body = connection.inputStream.bufferedReader().use { it.readText() }
                val json = JSONObject(body)
                val fixtures = json.optJSONArray("fixtures")
                runOnUiThread {
                    content.removeAllViews()
                    if (fixtures == null || fixtures.length() == 0) addLine("لا توجد مباريات متاحة حالياً أو لم تصل البيانات بعد.")
                    else for (i in 0 until fixtures.length()) {
                        val match = fixtures.getJSONObject(i)
                        val teams = match.optJSONObject("teams")
                        val home = teams?.optJSONObject("home")?.optString("name", "الفريق الأول") ?: "الفريق الأول"
                        val away = teams?.optJSONObject("away")?.optString("name", "الفريق الثاني") ?: "الفريق الثاني"
                        val league = match.optJSONObject("league")?.optString("name", "") ?: ""
                        val prediction = match.optJSONObject("prediction")
                        val advice = prediction?.optJSONObject("predictions")?.optString("advice", "لا يتوفر ترشيح موثوق") ?: "لا يتوفر ترشيح موثوق"
                        addLine("$home × $away\n$league\n$advice\n────────────────")
                    }
                }
            } catch (e: Exception) {
                runOnUiThread { content.removeAllViews(); addLine("تعذر الاتصال بالخدمة. تأكد من نشرها وإعداد عنوانها.") }
            }
        }
    }

    private fun addLine(value: String) {
        content.addView(TextView(this).apply { text = value; textSize = 17f; setTextColor(0xFFFFFFFF.toInt()); setPadding(0, 16, 0, 16) })
    }
}
