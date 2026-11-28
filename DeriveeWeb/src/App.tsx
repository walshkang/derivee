import { useEffect, useState } from 'preact/hooks';
import { registerSW } from 'virtual:pwa-register';
import { useOnlineStatus } from './hooks/useOnlineStatus';
import { useIsIOSInstallable } from './hooks/useIsIOSInstallable';
import { Header } from './components/Header';
import { SearchBar } from './components/SearchBar';
import { PackInstaller } from './components/PackInstaller';
import { BasemapView } from './components/BasemapView';
import { TripPlanner, type PickedMapPoint } from './components/TripPlanner';
import { SystemInfoDrawer } from './components/SystemInfoDrawer';
import { InstallModal } from './components/InstallModal';
import { BottomSheet } from './components/BottomSheet';
import { TransitOverlays } from './components/TransitOverlays';
import type { InstalledPackState } from './types/pack';
import type { StreetLegSpec } from './types/streetRouting';
import { isPackDismissed, setPackDismissed } from './utils/opfs';
import { useTheme } from './hooks/useTheme';
import type { Map } from 'maplibre-gl';

export function App() {
  const isOnline = useOnlineStatus();
  const { theme, resolvedTheme, setTheme } = useTheme();
  const { isStandalone, isIOS, canPromptNative, isOpen, closeModal, promptInstall } = useIsIOSInstallable();
  const [packState, setPackState] = useState<InstalledPackState | null>(null);
  const [packDismissed, setPackDismissedState] = useState<boolean>(() => isPackDismissed());
  const [packExpanded, setPackExpanded] = useState<boolean>(false);
  const [mapInstance, setMapInstance] = useState<Map | null>(null);
  const [focusedRouteId, setFocusedRouteId] = useState<string | null>(null);
  const [activeStreetLegs, setActiveStreetLegs] = useState<StreetLegSpec[]>([]);
  const [pinPickTarget, setPinPickTarget] = useState<'origin' | 'dest' | null>(null);
  const [pickedMapPoint, setPickedMapPoint] = useState<PickedMapPoint | null>(null);
  const [sheetDetent, setSheetDetent] = useState<number>(15);

  useEffect(() => {
    if ('serviceWorker' in navigator) {
      registerSW({
        immediate: true,
        onNeedRefresh() {
          // eslint-disable-next-line no-console
          console.info('[Dérivée PWA] New content available');
        },
        onOfflineReady() {
          // eslint-disable-next-line no-console
          console.info('[Dérivée PWA] Shell precached and ready offline');
        }
      });
    }
  }, []);

  const handleDismissPack = () => {
    setPackDismissed(true);
    setPackDismissedState(true);
    setPackExpanded(false);
  };

  const handleOpenTransitPack = () => {
    setPackDismissed(false);
    setPackDismissedState(false);
    setPackExpanded(true);
  };

  const handleToggleExpandPack = () => {
    setPackExpanded((prev) => !prev);
  };

  const handleInstallSuccess = () => {
    setPackDismissed(false);
    setPackDismissedState(false);
    setPackExpanded(false);
  };

  return (
    <div class="app-layout">
      {/* Full-screen offline vector basemap base layer */}
      <BasemapView theme={resolvedTheme} onMapLoaded={setMapInstance} />

      <TransitOverlays
        map={mapInstance}
        isPackInstalled={Boolean(packState?.isInstalled)}
        focusedRouteId={focusedRouteId}
        activeStreetLegs={activeStreetLegs}
        onPickMapPoint={
          pinPickTarget
            ? (pt) => {
                setPickedMapPoint({
                  target: pinPickTarget,
                  lat: pt.lat,
                  lng: pt.lng,
                  nonce: Date.now(),
                });
                setPinPickTarget(null);
              }
            : undefined
        }
      />

      <Header
        isOnline={isOnline}
        isStandalone={isStandalone}
        canInstall={isIOS || canPromptNative}
        onTriggerInstall={promptInstall}
      />

      <BottomSheet
        isOpen={true}
        detents={[15, 50, 90]}
        defaultDetent={15}
        activeDetent={sheetDetent}
        onDetentChange={setSheetDetent}
        theme={theme}
        onThemeChange={setTheme}
      >
        <SearchBar />
        <PackInstaller
          onPackStateChange={setPackState}
          isOnline={isOnline}
          isDismissed={packDismissed}
          isExpanded={packExpanded}
          onDismiss={handleDismissPack}
          onToggleExpand={handleToggleExpandPack}
          onInstallSuccess={handleInstallSuccess}
        />
        {Boolean(packState?.isInstalled) && (
          <TripPlanner
            isInstalled={true}
            onFocusedRouteIdChange={setFocusedRouteId}
            onStreetLegsChange={setActiveStreetLegs}
            pinPickTarget={pinPickTarget}
            onRequestMapPick={setPinPickTarget}
            pickedMapPoint={pickedMapPoint}
            onSelectLeg={(leg) => {
              if (leg && sheetDetent < 50) {
                setSheetDetent(50);
              }
            }}
          />
        )}
      </BottomSheet>

      <SystemInfoDrawer
        isOnline={isOnline}
        packState={packState}
        onOpenTransitPack={handleOpenTransitPack}
      />

      <InstallModal
        isOpen={isOpen}
        onClose={closeModal}
      />
    </div>
  );
}
