package ai.crane.android;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

/** 核对码必须与 Core 的 src/auth.ts pairCheckCode 逐字一致；期望值由 Core 的实现直接算出。 */
public class PairCheckCodeTest {
    @Test public void matchesCoreWithoutTls() {
        assertEquals("62DF-A132", MainActivity.pairCheckCode("ABCDE-FGHIJ", ""));
    }

    @Test public void normalizesCodeCaseAndCertificateSeparators() {
        assertEquals("0B7D-CDA1", MainActivity.pairCheckCode("abcde-fghij", "aa:bb:cc"));
        assertEquals("A43E-D36D", MainActivity.pairCheckCode("12345-67890", "0F:1E:2D:3C"));
    }

    @Test public void nullInputsAreTreatedAsEmpty() {
        assertEquals(MainActivity.pairCheckCode("", ""), MainActivity.pairCheckCode(null, null));
    }
}
