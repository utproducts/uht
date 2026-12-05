import React, { useRef, useState, useEffect } from 'react';
import { NAVY_TAB_BAR } from '../navigation/AppNavigator';
import { View, Text, StyleSheet, ActivityIndicator, TouchableOpacity } from 'react-native';
import { WebView } from 'react-native-webview';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors, fonts } from '../constants/theme';
import ScreenHeader from '../components/ScreenHeader';
import { getToken } from '../services/auth';

/**
 * The full scorekeeper console (PIN page + GameSheet-style scoring) rendered
 * inside the app. One codebase with the website - the page itself handles
 * PINs, sign-offs, and scoring; this screen just hosts it natively.
 *
 * Directors/admins arrive with a gameId param and no PIN: their account
 * token is injected into the page so every write authenticates as staff,
 * giving them the full sheet (goals, penalties, shots, lineups) for any
 * game - including fixing a sheet after the game went final.
 */
export default function ScoringConsoleScreen({ navigation, route }: any) {
  const gameId: string | undefined = route?.params?.gameId;
  const webref = useRef<WebView>(null);
  const [loading, setLoading] = useState(true);
  // undefined = still reading SecureStore; null = no token (PIN flow only)
  const [token, setToken] = useState<string | null | undefined>(undefined);
  const insets = useSafeAreaInsets();

  useEffect(() => {
    getToken().then(t => setToken(t || null)).catch(() => setToken(null));
  }, []);

  // Freeze the cache-busted URL for this mount so the WebView never reloads
  // mid-game when the minute ticks over
  const [consoleUri] = useState(() => {
    const v = Math.floor(Date.now() / 60000);
    return gameId
      ? `https://ultimatetournaments.com/scoring/game?gameId=${encodeURIComponent(gameId)}&v=${v}`
      : `https://ultimatetournaments.com/scoring?v=${v}`;
  });

  // Full-screen console: the tab bar covered the page's bottom buttons and
  // invites accidental tab taps mid-game - hide it while scoring
  useEffect(() => {
    const tabNav = navigation.getParent();
    tabNav?.setOptions({ tabBarStyle: { display: 'none' } });
    return () => tabNav?.setOptions({ tabBarStyle: NAVY_TAB_BAR });
  }, [navigation]);

  return (
    <View style={styles.screen}>
      <ScreenHeader
        title={gameId ? 'Scoresheet' : 'Scoring Console'}
        showBack
        onBack={() => navigation.goBack()}
        rightAction={
          <TouchableOpacity onPress={() => webref.current?.reload()} style={{ padding: 6 }}>
            <Ionicons name="refresh" size={20} color={colors.white} />
          </TouchableOpacity>
        }
      />
      <View style={{ flex: 1, paddingBottom: insets.bottom }}>
        {token !== undefined && (
        <WebView
          ref={webref}
          // cache-bust per mount so scorekeepers always get the latest console
          source={{ uri: consoleUri }}
          cacheEnabled={false}
          style={{ flex: 1 }}
          onLoadEnd={() => setLoading(false)}
          // Staff token into the page before it boots - the console falls
          // back to Bearer auth when no PIN is in the URL
          injectedJavaScriptBeforeContentLoaded={
            token ? `try { localStorage.setItem('uht_token', ${JSON.stringify(token)}); } catch (e) {} true;` : undefined
          }
          allowsBackForwardNavigationGestures
          // Pull-to-refresh removed: a stray downward swipe mid-game reloads
          // the page, which dead-ends on rinks with no wifi. The header
          // refresh button still force-reloads when needed.
          // Friendly screen instead of the raw iOS "Error loading page" -
          // the page needs a connection to open; once open, the console's
          // own offline outbox takes over.
          renderError={() => (
            <View style={styles.errorWrap}>
              <Ionicons name="wifi-outline" size={44} color={colors.navy} style={{ marginBottom: 14 }} />
              <Text style={styles.errorTitle} maxFontSizeMultiplier={1.2}>No internet connection</Text>
              <Text style={styles.errorBody} maxFontSizeMultiplier={1.2}>
                The scoresheet needs a connection to open. Join the rink WiFi or a phone hotspot, then tap Retry.
              </Text>
              <Text style={styles.errorBody} maxFontSizeMultiplier={1.2}>
                Tip: open the scoresheet while you still have signal and keep it on screen. If WiFi drops during the game, scoring keeps working and syncs automatically when signal returns.
              </Text>
              <TouchableOpacity style={styles.retryBtn} onPress={() => webref.current?.reload()}>
                <Ionicons name="refresh" size={16} color={colors.white} />
                <Text style={styles.retryText} maxFontSizeMultiplier={1.2}>Retry</Text>
              </TouchableOpacity>
            </View>
          )}
          domStorageEnabled
          javaScriptEnabled
          setSupportMultipleWindows={false}
        />
        )}
        {loading && (
          <View style={styles.loader} pointerEvents="none">
            <ActivityIndicator size="large" color={colors.navy} />
          </View>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  loader: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(242,243,245,0.7)' },
  errorWrap: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.bg, paddingHorizontal: 28 },
  errorTitle: { fontSize: 18, color: colors.navy, ...fonts.bold, marginBottom: 10, textAlign: 'center' },
  errorBody: { fontSize: 14, color: '#5b6b83', ...fonts.semibold, textAlign: 'center', marginBottom: 14, lineHeight: 20, maxWidth: 420 },
  retryBtn: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: colors.navy, paddingVertical: 12, paddingHorizontal: 26, borderRadius: 10, marginTop: 6 },
  retryText: { color: colors.white, fontSize: 15, ...fonts.bold },
});
