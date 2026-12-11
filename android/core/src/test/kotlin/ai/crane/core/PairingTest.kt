package ai.crane.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** 核对码必须与 Core 的 src/auth.ts pairCheckCode 逐字一致；期望值由 Core 的实现直接算出。 */
class PairingTest {
    @Test fun matchesCoreWithoutTls() = assertEquals("62DF-A132", Pairing.pairCheckCode("ABCDE-FGHIJ", ""))

    @Test fun normalizesCodeCaseAndCertificateSeparators() {
        assertEquals("0B7D-CDA1", Pairing.pairCheckCode("abcde-fghij", "aa:bb:cc"))
        assertEquals("A43E-D36D", Pairing.pairCheckCode("12345-67890", "0F:1E:2D:3C"))
    }

    @Test fun nullInputsAreTreatedAsEmpty() = assertEquals(Pairing.pairCheckCode("", ""), Pairing.pairCheckCode(null, null))

    @Test fun pairLinkParsesCliQr() {
        val l = PairLink.parse("crane://pair?server=http%3A%2F%2F192.168.1.5%3A7788%2F&code=ABCDE-FGHIJ&cert256=AA%3ABB")!!
        assertEquals("http://192.168.1.5:7788/", l.server)
        assertEquals("ABCDE-FGHIJ", l.code)
        assertEquals("AA:BB", l.cert256)
        assertTrue(l.complete)
        assertFalse(PairLink.parse("crane://pair?code=X")!!.complete)
        assertNull(PairLink.parse("https://example.com/pair?code=X"))
    }

    @Test fun originRules() {
        assertEquals("http://192.168.1.5:7788/", Origins.validate(" http://192.168.1.5:7788 "))
        assertEquals("http://100.101.1.2:7788/", Origins.validate("http://100.101.1.2:7788/")) // Tailscale CGNAT
        assertEquals("http://10.0.2.2:7788/", Origins.validate("http://10.0.2.2:7788"))
        assertEquals("https://crane.example.com/", Origins.validate("https://crane.example.com"))
        assertEquals("public_http", assertThrows(OriginException::class.java) { Origins.validate("http://8.8.8.8:7788") }.code)
        assertEquals("public_http", assertThrows(OriginException::class.java) { Origins.validate("http://crane.example.com") }.code)
        assertEquals("public_http", assertThrows(OriginException::class.java) { Origins.validate("http://100.128.0.1") }.code)
        assertEquals("origin_only", assertThrows(OriginException::class.java) { Origins.validate("http://192.168.1.5:7788/api") }.code)
        assertEquals("origin_only", assertThrows(OriginException::class.java) { Origins.validate("http://u:p@192.168.1.5/") }.code)
        assertEquals("scheme", assertThrows(OriginException::class.java) { Origins.validate("ftp://192.168.1.5/") }.code)
    }

    @Test fun connectionAlternatesSkipLoopbackAndPrimary() {
        val conn = parseJson("""{"addresses":["http://127.0.0.1:7788/","http://192.168.1.5:7788/","http://100.80.1.1:7788/","http://8.8.8.8:1/"]}""").asObject()
        assertEquals(listOf("http://100.80.1.1:7788/"), ConnectionInfo.alternates(conn, "http://192.168.1.5:7788/"))
    }
}
