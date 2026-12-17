# Native SSH calls these methods by name on a picker-owned instance.
-keep class com.readest.native_bridge.SftpIdentity {
    static com.readest.native_bridge.SftpIdentity slot(java.lang.String, boolean, java.lang.String);
    void createSlot();
    void revoke();
    byte[] publicModulus();
    byte[] signUserAuth(byte[]);
}
