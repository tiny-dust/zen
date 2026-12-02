package com.zen.mobile;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(ZenUpdaterPlugin.class);
        registerPlugin(ZenNotifyPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
