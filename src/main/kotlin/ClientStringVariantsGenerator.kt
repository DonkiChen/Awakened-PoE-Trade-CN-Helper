import com.google.gson.annotations.SerializedName
import com.google.gson.reflect.TypeToken
import util.gson
import java.io.File
import java.nio.charset.StandardCharsets

/**
 * Generates parser compatibility aliases from the exported game ClientStrings tables.
 *
 * Run from the Helper root:
 *   .\gradlew.bat generateClientStringVariants
 *   .\gradlew.bat generateClientStringVariants --args=--check
 */
object ClientStringVariantsGenerator {
    private const val DEFAULT_INPUT = "data_repo/exported"
    private const val DEFAULT_OUTPUT = "../renderer/src/parser/client-string-variants.generated.ts"
    private val supportedLocales = setOf("Simplified Chinese", "Traditional Chinese")
    private val rowsType = object : TypeToken<List<ExportedClientString>>() {}.type

    private data class ExportedClientString(
        @SerializedName(value = "Id", alternate = ["id"]) val id: String,
        @SerializedName(value = "Text", alternate = ["text"]) val text: String,
    )

    @JvmStatic
    fun main(args: Array<String>) {
        var inputDir = File(DEFAULT_INPUT)
        var outputFile = File(DEFAULT_OUTPUT)
        var checkOnly = false

        var index = 0
        while (index < args.size) {
            when (args[index]) {
                "--check" -> checkOnly = true
                "--input" -> {
                    require(index + 1 < args.size) { "--input requires a directory" }
                    inputDir = File(args[++index])
                }
                "--output" -> {
                    require(index + 1 < args.size) { "--output requires a file" }
                    outputFile = File(args[++index])
                }
                else -> error(
                    "Usage: generateClientStringVariants [--check] [--input <exported-dir>] [--output <file>]"
                )
            }
            index++
        }

        generate(inputDir, outputFile, checkOnly)
    }

    internal fun generate(
        inputDir: File = File(DEFAULT_INPUT),
        outputFile: File = File(DEFAULT_OUTPUT),
        checkOnly: Boolean = false,
    ) {
        val sourceFiles = inputDir.walkTopDown()
            .filter { file ->
                file.isFile &&
                    file.name == "ClientStrings.json" &&
                    file.parentFile?.name in supportedLocales &&
                    file.parentFile?.parentFile?.name == "tables"
            }
            .sortedBy { it.relativeTo(inputDir).invariantSeparatorsPath }
            .toList()

        require(sourceFiles.isNotEmpty()) {
            "No Chinese ClientStrings.json files found under ${inputDir.path}"
        }

        val aliases = linkedMapOf<String, MutableSet<String>>()
        sourceFiles.forEach { file ->
            val strings = file.reader(StandardCharsets.UTF_8).use { reader ->
                @Suppress("UNCHECKED_CAST")
                (gson.fromJson<List<ExportedClientString>>(reader, rowsType) ?: emptyList())
                    .associate { it.id to it.text }
            }
            buildAliases(strings).forEach { (key, values) ->
                aliases.getOrPut(key) { sortedSetOf() }.addAll(values)
            }
        }

        val generated = render(aliases.mapValues { (_, values) -> values.toList() })
        if (checkOnly) {
            require(outputFile.isFile) {
                "Generated alias file is missing: ${outputFile.path}. Run generateClientStringVariants."
            }
            val existing = outputFile.readText(StandardCharsets.UTF_8).normalizeLineEndings()
            require(existing == generated.normalizeLineEndings()) {
                "Generated client string aliases are out of date: ${outputFile.path}. " +
                    "Run generateClientStringVariants to update them."
            }
            println("Client string aliases are up to date.")
        } else {
            outputFile.parentFile?.mkdirs()
            outputFile.writeText(generated, StandardCharsets.UTF_8)
            println("Generated client string aliases at ${outputFile.path}.")
        }
    }

    internal fun buildAliases(strings: Map<String, String>): Map<String, List<String>> {
        val aliases = linkedMapOf<String, MutableSet<String>>()
        fun add(key: String, value: String?) {
            value?.takeIf(String::isNotBlank)?.let { aliases.getOrPut(key) { linkedSetOf() }.add(it) }
        }

        add("SPLIT", strings["ItemPopupSplit"]?.let(::visibleText)?.trim())
        add("IMPLICIT_MODIFIER", strings["ModDescriptionLineImplicit"]?.let(::visibleText)?.trim())
        add("CORRUPTED_IMPLICIT", strings["ModDescriptionLineCorruptedImplicit"]?.let(::visibleText)?.trim())

        val prefixLabel = strings["ModDescriptionLinePrefix"]?.let(::extractModifierLabel)
        val suffixLabel = strings["ModDescriptionLineSuffix"]?.let(::extractModifierLabel)
        add("PREFIX_MODIFIER", prefixLabel)
        add("SUFFIX_MODIFIER", suffixLabel)
        val craftedPrefix = strings["ModDescriptionLineCraftedPrefix"]?.let(::extractModifierLabel)
        val craftedSuffix = strings["ModDescriptionLineCraftedSuffix"]?.let(::extractModifierLabel)
        val fractured = strings["ModDescriptionLineFractured"]
        val crafted = strings["ModDescriptionLineCrafted"]
        val rareOnly = strings["ModDescriptionLineRareOnly"]

        addTemplateAlias(aliases, "FRACTURED_PREFIX", fractured, prefixLabel)
        addTemplateAlias(aliases, "FRACTURED_SUFFIX", fractured, suffixLabel)
        addTemplateAlias(aliases, "CRAFTED_PREFIX", crafted, prefixLabel)
        addTemplateAlias(aliases, "CRAFTED_SUFFIX", crafted, suffixLabel)
        add("CRAFTED_PREFIX", craftedPrefix)
        add("CRAFTED_SUFFIX", craftedSuffix)
        addTemplateAlias(aliases, "RARE_ONLY_PREFIX", rareOnly, prefixLabel)
        addTemplateAlias(aliases, "RARE_ONLY_SUFFIX", rareOnly, suffixLabel)

        add(
            "UNSCALABLE_VALUE",
            strings["DescriptionLabelFixedValueStat"]?.let(::visibleText)?.trimEnd()
        )
        add(
            "MEMORY_STRANDS",
            strings["ZanaInfluencedItem"]?.let(::visibleText)?.trim()?.let { value ->
                if (value.endsWith(":") || value.endsWith("：")) "$value " else "$value: "
            }
        )
        add("FOULBORN_MODIFIER", strings["ModDescriptionLineBrequelMutated"]?.let(::visibleText)?.trim())
        add("VESTIGIAL_IMPLICIT", strings["ModDescriptionLineDivergentImplicit"]?.let(::visibleText)?.trim())

        return aliases.mapValues { (_, values) -> values.toList() }
    }

    private fun addTemplateAlias(
        aliases: MutableMap<String, MutableSet<String>>,
        key: String,
        template: String?,
        modifierLabel: String?,
    ) {
        if (template == null || modifierLabel.isNullOrBlank() || "{0}" !in template) return
        val result = visibleText(template).replace("{0}", modifierLabel).trim()
        if (result.isNotBlank()) aliases.getOrPut(key) { linkedSetOf() }.add(result)
    }

    private fun extractModifierLabel(template: String): String? {
        val visible = visibleText(template)
        val beforeName = visible.substringBefore("{0}")
        return beforeName.trim().trimSurroundingQuotes().takeIf(String::isNotBlank)
    }

    /**
     * Removes PoE markup tags and their grouping braces while preserving
     * numbered placeholders such as {0}.
     */
    internal fun visibleText(value: String): String {
        val result = StringBuilder()
        var index = 0

        while (index < value.length) {
            when (value[index]) {
                '<' -> {
                    val tagEnd = value.indexOf('>', index)
                    if (tagEnd == -1) {
                        result.append(value[index++])
                    } else {
                        index = tagEnd + 1
                    }
                }
                '{' -> {
                    val placeholderEnd = value.indexOf('}', index + 1)
                    if (placeholderEnd > index + 1 &&
                        value.substring(index + 1, placeholderEnd).all(Char::isDigit)
                    ) {
                        result.append(value, index, placeholderEnd + 1)
                        index = placeholderEnd + 1
                        continue
                    }

                    val groupEnd = findGroupEnd(value, index)
                    if (groupEnd == -1) {
                        index++
                    } else {
                        result.append(visibleText(value.substring(index + 1, groupEnd)))
                        index = groupEnd + 1
                    }
                }
                '}' -> index++
                else -> result.append(value[index++])
            }
        }

        return result.toString()
    }

    private fun findGroupEnd(value: String, start: Int): Int {
        var depth = 0
        for (index in start until value.length) {
            when (value[index]) {
                '{' -> depth++
                '}' -> {
                    depth--
                    if (depth == 0) return index
                }
            }
        }
        return -1
    }

    private fun String.trimSurroundingQuotes(): String =
        trim().trim('"', '\'', '“', '”', '「', '」', '『', '』', '＂').trim()

    private fun render(aliases: Map<String, List<String>>): String = buildString {
        appendLine("// Generated by the Helper's generateClientStringVariants task. Do not edit.")
        appendLine("export const PARSER_CLIENT_STRING_ALIASES = {")
        val entries = aliases.toSortedMap().filterValues { it.isNotEmpty() }.entries.toList()
        entries.forEachIndexed { index, (key, values) ->
            append("  ")
            append(key)
            append(": [")
            append(values.joinToString(", ") { it.toTypeScriptString() })
            appendLine(if (index < entries.lastIndex) "]," else "]")
        }
        appendLine("} as const")
    }

    private fun String.toTypeScriptString(): String =
        "'" + replace("\\", "\\\\")
            .replace("'", "\\'")
            .replace("\r", "\\r")
            .replace("\n", "\\n")
            .replace("\u2028", "\\u2028")
            .replace("\u2029", "\\u2029") + "'"

    private fun String.normalizeLineEndings() = replace("\r\n", "\n")
}
