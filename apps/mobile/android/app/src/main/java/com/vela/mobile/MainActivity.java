package com.vela.mobile;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(VelaUpdaterPlugin.class);
        registerPlugin(VelaNotifyPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
