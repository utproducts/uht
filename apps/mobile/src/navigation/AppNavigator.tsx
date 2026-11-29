import React, { useEffect, useState, useRef } from 'react';
import { NavigationContainer, NavigationContainerRef } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { Linking, ActivityIndicator, View, StyleSheet, Platform } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors } from '../constants/theme';
import { getToken } from '../services/auth';
import { registerForPushNotifications, refreshBadgeCount, addNotificationListener, addResponseListener } from '../services/notifications';

// Screens
import WelcomeScreen from '../screens/WelcomeScreen';
import SignUpScreen from '../screens/SignUpScreen';
import LoginScreen from '../screens/LoginScreen';
import FollowTeamsScreen from '../screens/FollowTeamsScreen';
import HomeScreen from '../screens/HomeScreen';
import EventsScreen from '../screens/EventsScreen';
import EventDetailScreen from '../screens/EventDetailScreen';
import MyTeamsScreen from '../screens/MyTeamsScreen';
import MyEventsScreen from '../screens/MyEventsScreen';
import ShopScreen from '../screens/ShopScreen';
import MenuScreen from '../screens/MenuScreen';
import CreateTeamScreen from '../screens/CreateTeamScreen';
import CoachOnboardingScreen from '../screens/CoachOnboardingScreen';
import TeamDetailScreen from '../screens/TeamDetailScreen';
import RegisterEventScreen from '../screens/RegisterEventScreen';
import ScorekeeperScreen from '../screens/ScorekeeperScreen';
import AccountSettingsScreen from '../screens/AccountSettingsScreen';
import NotificationSettingsScreen from '../screens/NotificationSettingsScreen';
import AdminRegistrationsScreen from '../screens/AdminRegistrationsScreen';
import NotificationsInboxScreen from '../screens/NotificationsInboxScreen';
import ScoreGameScreen from '../screens/ScoreGameScreen';
import DirectorGamesScreen from '../screens/DirectorGamesScreen';
// react-native-webview's native module only exists in the 1.0.7+ binary.
// On older binaries requiring it throws, which would crash the whole app at
// launch (AppNavigator loads every screen) - fall back to a browser-link screen.
let ScoringConsoleScreen: any;
try {
  ScoringConsoleScreen = require('../screens/ScoringConsoleScreen').default;
} catch {
  ScoringConsoleScreen = require('../screens/ScoringConsoleFallback').default;
}
import { DirectorCheckinScreen, DirectorPinsScreen, DirectorChampionsScreen, DirectorRinksScreen, DirectorTeamCodesScreen, DirectorLockerRoomsScreen, DirectorVenueSetupScreen, DirectorRulesScreen } from '../screens/DirectorToolsScreen';
import { OrgDetailsScreen, OrgTeamsScreen, OrgEventsScreen, OrgStatsScreen } from '../screens/OrgScreens';
import TeamStatsScreen from '../screens/TeamStatsScreen';
import GameSheetsScreen from '../screens/GameSheetsScreen';
import LiveGameScreen from '../screens/LiveGameScreen';
import RewardRevealScreen from '../screens/RewardRevealScreen';
import ScoresheetScreen from '../screens/ScoresheetScreen';

const Stack = createNativeStackNavigator();
const MenuStack = createNativeStackNavigator();
const Tab = createBottomTabNavigator();

// New 5-tab icon map: Home, My Teams, My Events, Find Events, Menu
const TAB_ICONS: Record<string, { active: keyof typeof Ionicons.glyphMap; inactive: keyof typeof Ionicons.glyphMap }> = {
  Home: { active: 'home', inactive: 'home-outline' },
  'My Teams': { active: 'people', inactive: 'people-outline' },
  'My Events': { active: 'calendar', inactive: 'calendar-outline' },
  'Find Events': { active: 'search', inactive: 'search-outline' },
  Menu: { active: 'menu', inactive: 'menu-outline' },
};

function MenuStackNavigator() {
  return (
    <MenuStack.Navigator screenOptions={{ headerShown: false }}>
      <MenuStack.Screen name="MenuHome" component={MenuScreen} />
      <MenuStack.Screen name="Scorekeeper" component={ScorekeeperScreen} options={{ animation: 'slide_from_right' }} />
      <MenuStack.Screen name="AccountSettings" component={AccountSettingsScreen} options={{ animation: 'slide_from_right' }} />
      <MenuStack.Screen name="NotificationSettings" component={NotificationSettingsScreen} options={{ animation: 'slide_from_right' }} />
      <MenuStack.Screen name="AdminRegistrations" component={AdminRegistrationsScreen} options={{ animation: 'slide_from_right' }} />
      <MenuStack.Screen name="ScoreGame" component={ScoreGameScreen} options={{ animation: 'slide_from_right' }} />
      <MenuStack.Screen name="DirectorGames" component={DirectorGamesScreen} options={{ animation: 'slide_from_right' }} />
      <MenuStack.Screen name="ScoringConsole" component={ScoringConsoleScreen} options={{ animation: 'slide_from_right' }} />
      <MenuStack.Screen name="Shop" component={ShopScreen} options={{ animation: 'slide_from_right' }} />
    </MenuStack.Navigator>
  );
}

// Stack navigators for each tab so detail screens keep the tab bar visible
const HomeStackNav = createNativeStackNavigator();
const MyTeamsStackNav = createNativeStackNavigator();
const MyEventsStackNav = createNativeStackNavigator();
const FindEventsStackNav = createNativeStackNavigator();

function HomeStackNavigator() {
  return (
    <HomeStackNav.Navigator screenOptions={{ headerShown: false }}>
      <HomeStackNav.Screen name="HomeScreen" component={HomeScreen} />
      <HomeStackNav.Screen name="EventDetail" component={EventDetailScreen} options={{ animation: 'slide_from_right' }} />
      <HomeStackNav.Screen name="DirectorGames" component={DirectorGamesScreen} options={{ animation: 'slide_from_right' }} />
      <HomeStackNav.Screen name="DirectorCheckin" component={DirectorCheckinScreen} options={{ animation: 'slide_from_right' }} />
      <HomeStackNav.Screen name="DirectorPins" component={DirectorPinsScreen} options={{ animation: 'slide_from_right' }} />
      <HomeStackNav.Screen name="DirectorChampions" component={DirectorChampionsScreen} options={{ animation: 'slide_from_right' }} />
      <HomeStackNav.Screen name="DirectorRinks" component={DirectorRinksScreen} options={{ animation: 'slide_from_right' }} />
      <HomeStackNav.Screen name="DirectorTeamCodes" component={DirectorTeamCodesScreen} options={{ animation: 'slide_from_right' }} />
      <HomeStackNav.Screen name="DirectorLockerRooms" component={DirectorLockerRoomsScreen} options={{ animation: 'slide_from_right' }} />
      <HomeStackNav.Screen name="DirectorVenueSetup" component={DirectorVenueSetupScreen} options={{ animation: 'slide_from_right' }} />
      <HomeStackNav.Screen name="DirectorRules" component={DirectorRulesScreen} options={{ animation: 'slide_from_right' }} />
      <HomeStackNav.Screen name="ScoringConsole" component={ScoringConsoleScreen} options={{ animation: 'slide_from_right' }} />
      <HomeStackNav.Screen name="OrgDetails" component={OrgDetailsScreen} options={{ animation: 'slide_from_right' }} />
      <HomeStackNav.Screen name="OrgTeams" component={OrgTeamsScreen} options={{ animation: 'slide_from_right' }} />
      <HomeStackNav.Screen name="OrgEvents" component={OrgEventsScreen} options={{ animation: 'slide_from_right' }} />
      <HomeStackNav.Screen name="OrgStats" component={OrgStatsScreen} options={{ animation: 'slide_from_right' }} />
      <HomeStackNav.Screen name="TeamStats" component={TeamStatsScreen} options={{ animation: 'slide_from_right' }} />
      <HomeStackNav.Screen name="GameSheets" component={GameSheetsScreen} options={{ animation: 'slide_from_right' }} />
      <HomeStackNav.Screen name="TeamDetail" component={TeamDetailScreen} options={{ animation: 'slide_from_right' }} />
      <HomeStackNav.Screen name="RegisterEvent" component={RegisterEventScreen} options={{ animation: 'slide_from_right' }} />
      <HomeStackNav.Screen name="NotificationsInbox" component={NotificationsInboxScreen} options={{ animation: 'slide_from_right' }} />
      <HomeStackNav.Screen name="Scoresheet" component={ScoresheetScreen} options={{ animation: 'slide_from_right' }} />
      <HomeStackNav.Screen name="LiveGame" component={LiveGameScreen} options={{ animation: 'slide_from_right' }} />
    </HomeStackNav.Navigator>
  );
}

function MyTeamsStackNavigator() {
  return (
    <MyTeamsStackNav.Navigator screenOptions={{ headerShown: false }}>
      <MyTeamsStackNav.Screen name="MyTeamsList" component={MyTeamsScreen} />
      <MyTeamsStackNav.Screen name="CreateTeam" component={CreateTeamScreen} options={{ animation: 'slide_from_right' }} />
      <MyTeamsStackNav.Screen name="TeamDetail" component={TeamDetailScreen} options={{ animation: 'slide_from_right' }} />
      <MyTeamsStackNav.Screen name="EventDetail" component={EventDetailScreen} options={{ animation: 'slide_from_right' }} />
      <MyTeamsStackNav.Screen name="RegisterEvent" component={RegisterEventScreen} options={{ animation: 'slide_from_right' }} />
      <MyTeamsStackNav.Screen name="Scoresheet" component={ScoresheetScreen} options={{ animation: 'slide_from_right' }} />
      <MyTeamsStackNav.Screen name="LiveGame" component={LiveGameScreen} options={{ animation: 'slide_from_right' }} />
      <MyTeamsStackNav.Screen name="NotificationsInbox" component={NotificationsInboxScreen} options={{ animation: 'slide_from_right' }} />
    </MyTeamsStackNav.Navigator>
  );
}

function MyEventsStackNavigator() {
  return (
    <MyEventsStackNav.Navigator screenOptions={{ headerShown: false }}>
      <MyEventsStackNav.Screen name="MyEventsList" component={MyEventsScreen} />
      <MyEventsStackNav.Screen name="EventDetail" component={EventDetailScreen} options={{ animation: 'slide_from_right' }} />
      <MyEventsStackNav.Screen name="RegisterEvent" component={RegisterEventScreen} options={{ animation: 'slide_from_right' }} />
      <MyEventsStackNav.Screen name="NotificationsInbox" component={NotificationsInboxScreen} options={{ animation: 'slide_from_right' }} />
      <MyEventsStackNav.Screen name="Scoresheet" component={ScoresheetScreen} options={{ animation: 'slide_from_right' }} />
      <MyEventsStackNav.Screen name="LiveGame" component={LiveGameScreen} options={{ animation: 'slide_from_right' }} />
    </MyEventsStackNav.Navigator>
  );
}

function FindEventsStackNavigator() {
  return (
    <FindEventsStackNav.Navigator screenOptions={{ headerShown: false }}>
      <FindEventsStackNav.Screen name="EventsList" component={EventsScreen} />
      <FindEventsStackNav.Screen name="EventDetail" component={EventDetailScreen} options={{ animation: 'slide_from_right' }} />
      <FindEventsStackNav.Screen name="RegisterEvent" component={RegisterEventScreen} options={{ animation: 'slide_from_right' }} />
      <FindEventsStackNav.Screen name="Scoresheet" component={ScoresheetScreen} options={{ animation: 'slide_from_right' }} />
      <FindEventsStackNav.Screen name="LiveGame" component={LiveGameScreen} options={{ animation: 'slide_from_right' }} />
      <FindEventsStackNav.Screen name="NotificationsInbox" component={NotificationsInboxScreen} options={{ animation: 'slide_from_right' }} />
    </FindEventsStackNav.Navigator>
  );
}

function MainTabs() {
  // Android phones with 3-button navigation (lots of Samsungs) report the
  // system bar as a bottom inset; a fixed-height tab bar sat underneath it
  const insets = useSafeAreaInsets();
  const androidBottom = Platform.OS === 'android' ? insets.bottom : 0;
  return (
    <Tab.Navigator
      screenOptions={({ route }) => ({
        headerShown: false,
        tabBarIcon: ({ focused, size }) => {
          const icons = TAB_ICONS[route.name];
          const iconName = focused ? icons.active : icons.inactive;
          return (
            <Ionicons
              name={iconName}
              size={22}
              color={focused ? colors.cyan : 'rgba(0, 204, 255, 0.5)'}
            />
          );
        },
        tabBarActiveTintColor: colors.cyan,
        tabBarInactiveTintColor: 'rgba(0, 204, 255, 0.5)',
        tabBarLabelStyle: styles.tabLabel,
        tabBarStyle: [styles.tabBar, androidBottom > 0 ? { height: 64 + androidBottom, paddingBottom: androidBottom } : null],
        tabBarItemStyle: styles.tabItem,
      })}
    >
      <Tab.Screen name="Home" component={HomeStackNavigator} />
      <Tab.Screen name="My Teams" component={MyTeamsStackNavigator} />
      <Tab.Screen name="My Events" component={MyEventsStackNavigator} />
      <Tab.Screen name="Find Events" component={FindEventsStackNavigator} />
      <Tab.Screen
        name="Menu"
        component={MenuStackNavigator}
        listeners={({ navigation, route }) => ({
          tabPress: (e) => {
            if (navigation.isFocused()) {
              e.preventDefault();
              navigation.navigate('Home');
            } else {
              e.preventDefault();
              navigation.navigate('Menu', { screen: 'MenuHome' });
            }
          },
        })}
      />
    </Tab.Navigator>
  );
}

export default function AppNavigator() {
  const [checking, setChecking] = useState(true);
  const [initialRoute, setInitialRoute] = useState<string>('Welcome');
  const navigationRef = useRef<NavigationContainerRef<any>>(null);

  useEffect(() => {
    (async () => {
      try {
        const token = await getToken();
        if (token) {
          setInitialRoute('Main');
          registerForPushNotifications();
          refreshBadgeCount();
        }
      } catch {}
      setChecking(false);
    })();

    const sub = addNotificationListener(() => {
      refreshBadgeCount();
    });

    const responseSub = addResponseListener((response: any) => {
      const data = response.notification?.request?.content?.data;
      if (data?.type === 'event_recap' && data?.event_id) {
        (navigationRef.current as any)?.navigate('Main', {
          screen: 'Home',
          params: { screen: 'EventDetail', params: { eventId: data.event_id, initialTab: 'info' } },
        });
      } else if (data?.type === 'app_review') {
        Linking.openURL('https://apps.apple.com/app/id6786085393?action=write-review').catch(() => {});
      } else if (data?.type === 'meeting_reward') {
        navigationRef.current?.navigate('RewardReveal' as never);
      } else if (data?.type === 'scoresheet' && data?.game_id) {
        (navigationRef.current as any)?.navigate('Main', {
          screen: 'Home',
          params: { screen: 'Scoresheet', params: { gameId: data.game_id } },
        });
      } else if (data?.type === 'three_stars' && data?.event_id) {
        (navigationRef.current as any)?.navigate('Main', {
          screen: 'Home',
          params: { screen: 'EventDetail', params: { eventId: data.event_id, initialTab: 'three_stars' } },
        });
      } else if ((data?.type === 'game_final' || data?.type === 'game_start') && data?.game_id) {
        // Final scores (and game starts) open the game itself - score plus
        // the full play-by-play
        (navigationRef.current as any)?.navigate('Main', {
          screen: 'Home',
          params: { screen: 'LiveGame', params: { gameId: data.game_id } },
        });
      } else if ((data?.type === 'game_final' || data?.type === 'game_start' || data?.type === 'game_delay' || data?.type === 'locker_room') && data?.event_id) {
        // Land on the event's Game Center so the tapped game is one tap away
        (navigationRef.current as any)?.navigate('Main', {
          screen: 'Home',
          params: { screen: 'EventDetail', params: { eventId: data.event_id } },
        });
      } else if (data?.type === 'open_url' && data?.url && /^https:\/\//.test(String(data.url))) {
        // Campaign pushes (champion merch etc.) open their link directly
        Linking.openURL(String(data.url)).catch(() => {});
      } else if (data?.type === 'event_photos' && data?.event_id) {
        // Photo reminders open the upload tab WITH the full message shown -
        // a bare tab switch made the notification vanish before it was read
        const content = response.notification?.request?.content;
        (navigationRef.current as any)?.navigate('Main', {
          screen: 'Home',
          params: { screen: 'EventDetail', params: {
            eventId: data.event_id, initialTab: 'photos',
            pushTitle: content?.title || null, pushBody: content?.body || null,
          } },
        });
      } else if (data?.type === 'checkin_reminder' && data?.event_id) {
        // Straight to My Schedule, where the check-in chips live
        (navigationRef.current as any)?.navigate('Main', {
          screen: 'Home',
          params: { screen: 'EventDetail', params: { eventId: data.event_id, initialTab: 'my_schedule' } },
        });
      } else if (data?.type === 'locker_missing' && data?.event_id) {
        // The "locker rooms not assigned" alarm takes directors straight to the
        // assignment tool, on the flagged game's venue/rink/day
        (navigationRef.current as any)?.navigate('Main', {
          screen: 'Home',
          params: { screen: 'DirectorLockerRooms', params: { alert: data } },
        });
      } else if (data?.event_id) {
        // Any other push that names an event (event_update, division_update, ...)
        (navigationRef.current as any)?.navigate('Main', {
          screen: 'Home',
          params: { screen: 'EventDetail', params: { eventId: data.event_id } },
        });
      } else {
        // No destination in the payload: open the alerts inbox so the full
        // message is one tap away
        (navigationRef.current as any)?.navigate('Main', {
          screen: 'Home',
          params: { screen: 'NotificationsInbox' },
        });
      }
    });

    return () => {
      sub.remove();
      responseSub.remove();
    };
  }, []);

  if (checking) {
    return (
      <View style={styles.loading}>
        <ActivityIndicator size="large" color={colors.navy} />
      </View>
    );
  }

  return (
    <NavigationContainer ref={navigationRef}>
      <Stack.Navigator
        initialRouteName={initialRoute}
        screenOptions={{ headerShown: false }}
      >
        <Stack.Screen name="Welcome" component={WelcomeScreen} />
        <Stack.Screen name="SignUp" component={SignUpScreen} />
        <Stack.Screen name="Login" component={LoginScreen} />
        <Stack.Screen name="CoachOnboarding" component={CoachOnboardingScreen} />
        <Stack.Screen name="FollowTeams" component={FollowTeamsScreen} />
        <Stack.Screen name="Main" component={MainTabs} />
        <Stack.Screen
          name="RewardReveal"
          component={RewardRevealScreen}
          options={{
            presentation: 'fullScreenModal',
            animation: 'fade',
          }}
        />
      </Stack.Navigator>
    </NavigationContainer>
  );
}

// Screens that hide the tab bar restore THIS - never `undefined`, which
// wipes the navy styling back to the default white bar
export let NAVY_TAB_BAR: any;
const styles = StyleSheet.create({
  loading: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: colors.bg,
  },
  tabBar: {
    backgroundColor: '#0a2240',
    borderTopWidth: 0,
    height: Platform.OS === 'ios' ? 88 : 64,
    paddingTop: 6,
    elevation: 8,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: -2 },
    shadowOpacity: 0.1,
    shadowRadius: 6,
  },
  tabItem: {
    paddingTop: 0,
  },
  tabLabel: {
    fontSize: 10,
    fontWeight: '600',
    marginTop: 2,
  },
});

NAVY_TAB_BAR = styles.tabBar;
