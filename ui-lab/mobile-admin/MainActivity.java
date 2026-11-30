package in.setupro.horeca.admin.review;
import android.app.Activity;
import android.os.Bundle;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.WebResourceRequest;
import android.view.View;
public final class MainActivity extends Activity {
 private WebView web;
 @Override public void onCreate(Bundle b){super.onCreate(b);getWindow().setStatusBarColor(0xff20262e);getWindow().setNavigationBarColor(0xff20262e);web=new WebView(this);web.setBackgroundColor(0xfff3f5f7);web.getSettings().setJavaScriptEnabled(true);web.getSettings().setDomStorageEnabled(true);web.getSettings().setAllowFileAccess(false);web.getSettings().setAllowContentAccess(false);web.getSettings().setAllowFileAccessFromFileURLs(false);web.getSettings().setAllowUniversalAccessFromFileURLs(false);web.setWebViewClient(new WebViewClient(){@Override public boolean shouldOverrideUrlLoading(WebView v,WebResourceRequest r){return true;}});setContentView(web);web.loadUrl("file:///android_asset/index.html");}
 @Override public void onBackPressed(){web.evaluateJavascript("if(typeof go==='function' && page!=='login'){go('overview');}",null);}
}