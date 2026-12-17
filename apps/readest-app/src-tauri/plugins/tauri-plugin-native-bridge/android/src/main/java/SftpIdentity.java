package com.readest.native_bridge;

import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import java.security.GeneralSecurityException;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.Signature;
import java.security.interfaces.RSAPublicKey;
import java.util.UUID;

// Native only. Never register as a Tauri command. Only device-generated keys.
final class SftpIdentity {
    enum Role { JUMP, TARGET }
    private final String alias;

    SftpIdentity(UUID library, Role role, UUID generation) {
        alias = "read-on.sftp." + library + "." + role.name() + "." + generation;
    }

    // JNI supplies only a profile/role-scoped slot. No alias or file input.
    static SftpIdentity slot(String library, boolean jump, String generation) {
        return new SftpIdentity(UUID.fromString(library), jump ? Role.JUMP : Role.TARGET,
                UUID.fromString(generation));
    }

    void createSlot() throws Exception {
        synchronized (SftpIdentity.class) {
            generate();
        }
    }

    private KeyStore store() throws Exception {
        if (Build.VERSION.SDK_INT < 28) throw new GeneralSecurityException("Device unsupported");
        KeyStore keys = KeyStore.getInstance("AndroidKeyStore");
        keys.load(null);
        return keys;
    }

    // A fresh generation is selected by native code on rebind. Never replace
    // a live key at the same alias, even when the device has been restored.
    synchronized RSAPublicKey generate() throws Exception {
        if (store().containsAlias(alias)) throw new GeneralSecurityException("Already bound");
        KeyPairGenerator generator = KeyPairGenerator.getInstance("RSA", "AndroidKeyStore");
        generator.initialize(new KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
                .setKeySize(3072)
                .setDigests(KeyProperties.DIGEST_SHA256)
                .setSignaturePaddings(KeyProperties.SIGNATURE_PADDING_RSA_PKCS1)
                .setUnlockedDeviceRequired(true)
                .build());
        return (RSAPublicKey) generator.generateKeyPair().getPublic();
    }

    RSAPublicKey publicKey() throws Exception {
        java.security.cert.Certificate certificate = store().getCertificate(alias);
        if (certificate == null) throw new GeneralSecurityException("Rebind required");
        return (RSAPublicKey) certificate.getPublicKey();
    }

    // Called only by the native SSH client. A fixed public representation
    // avoids passing a Java Key reference or any private material across JNI.
    byte[] publicModulus() throws Exception {
        RSAPublicKey key = publicKey();
        if (!key.getPublicExponent().equals(java.math.BigInteger.valueOf(65537))
                || key.getModulus().bitLength() != 3072) {
            throw new GeneralSecurityException("Unsupported identity");
        }
        byte[] signed = key.getModulus().toByteArray();
        if (signed.length != 385 || signed[0] != 0)
            throw new GeneralSecurityException("Invalid public key");
        return java.util.Arrays.copyOfRange(signed, 1, 385);
    }

    // Input is the SSH userauth transcript assembled by the native transport.
    byte[] signUserAuth(byte[] transcript) throws Exception {
        PrivateKey key = (PrivateKey) store().getKey(alias, null);
        if (key == null || key.getFormat() != null)
            throw new GeneralSecurityException("Non-exportable key required");
        Signature signature = Signature.getInstance("SHA256withRSA");
        signature.initSign(key);
        signature.update(transcript);
        return signature.sign();
    }

    void revoke() throws Exception {
        store().deleteEntry(alias);
    }
}
