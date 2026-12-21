package dev.gemijs.http

import java.io.IOException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.math.abs
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.DeserializationStrategy
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

/** Supply the API base URL, including its /api prefix. */
public class GemiHttpClient(baseUrl: String, okHttp: OkHttpClient = defaultClient) {
  private val client = okHttp.newBuilder()
    .retryOnConnectionFailure(false)
    .followRedirects(false)
    .build()
  private val base = baseUrl.toHttpUrl()

  /** Decodes replies. Encode request bodies with it too, so its settings apply both ways. */
  public val json: Json = Json { ignoreUnknownKeys = true }

  /**
   * [search] is a flat object of strings, numbers and booleans; a null is left out.
   * Without a [body], POST, PUT and PATCH send an empty one, which OkHttp requires.
   * GET and HEAD cannot carry a body: passing one throws [IllegalArgumentException].
   */
  public suspend fun <Output> send(
    method: String, segments: List<String>, search: JsonElement? = null, body: String? = null,
    output: DeserializationStrategy<Output>,
  ): Output {
    val url = base.newBuilder().apply {
      for (segment in segments) {
        require(segment.isNotEmpty() && segment != "." && segment != "..") { "Invalid path segment" }
        addPathSegment(segment)
      }
      for ((key, value) in search?.jsonObject.orEmpty().toSortedMap()) {
        value.queryText()?.let { addQueryParameter(key, it) }
      }
    }.build()
    val payload = body?.toRequestBody("application/json".toMediaType())
      ?: if (method in bodyMethods) ByteArray(0).toRequestBody() else null
    val request = Request.Builder().url(url)
      .method(method, payload)
      .build()
    val (code, data) = client.newCall(request).readResponse()
    if (code in 200..299) return json.decodeFromString(output, data)
    throw GemiHttpStatusException(code, data)
  }

  /** For a route with typed errors: a refusal that decodes as [rejection] is thrown as [exception]. */
  public suspend fun <Output, Failure> send(
    method: String, segments: List<String>, search: JsonElement? = null, body: String? = null,
    output: DeserializationStrategy<Output>, rejection: DeserializationStrategy<Failure>,
    exception: (Failure) -> GemiHttpException,
  ): Output =
    try {
      send(method, segments, search, body, output)
    } catch (refusal: GemiHttpStatusException) {
      // The route's error fields are wrapped. The status is the response's own, so a
      // generated type, which accepts only its declared status, refuses any other.
      val typed = try {
        val envelope = json.parseToJsonElement(refusal.body) as? JsonObject
        (envelope?.get("error") as? JsonObject)?.let { fields ->
          json.decodeFromJsonElement(rejection, JsonObject(fields + ("status" to JsonPrimitive(refusal.status))))
        }
      } catch (_: SerializationException) { null }
      throw if (typed != null) exception(typed) else refusal
    }

  private companion object {
    val defaultClient = OkHttpClient()
    val bodyMethods = setOf("POST", "PUT", "PATCH")
  }
}

/** One query value, written as the web client writes it: `1` rather than `1.0`. */
private fun JsonElement.queryText(): String? {
  if (this is JsonNull) return null
  require(this is JsonPrimitive) { "A search value must be a string, a number or a boolean" }
  if (isString) return content
  val number = content.toDoubleOrNull() ?: return content
  return if (number % 1.0 == 0.0 && abs(number) < 1e15) number.toLong().toString() else content
}

/** A refusal received from the server. Transport failures retain their IOException type. */
public open class GemiHttpException(public val status: Int) : RuntimeException("HTTP $status")

public class GemiHttpStatusException(status: Int, public val body: String) : GemiHttpException(status)

private suspend fun Call.readResponse(): Pair<Int, String> = suspendCancellableCoroutine { continuation ->
  continuation.invokeOnCancellation { cancel() }
  enqueue(object : Callback {
    override fun onResponse(call: Call, response: Response) {
      try {
        continuation.resume(response.use { it.code to it.body.string() })
      } catch (e: IOException) {
        continuation.resumeWithException(e)
      }
    }

    override fun onFailure(call: Call, e: IOException) {
      continuation.resumeWithException(e)
    }
  })
}
