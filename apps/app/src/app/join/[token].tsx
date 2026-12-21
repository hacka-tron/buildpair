import { Redirect, router, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import { Text } from "../../components/text";
import { Button, Screen, useStyles } from "../../components/ui";
import { acceptInvite } from "../../lib/api";
import { inviteOpened } from "../../lib/invite";
import { refreshSpaces } from "../../lib/spaces";
import { space, useColors } from "../../lib/theme";

/** Takes the token's place in the address once the owner has been asked. */
const ASKED = "asked";

/** buildpair.app/join/<token>: asks to join the space, or opens it if you're already in. */
export default function Join() {
  const colors = useColors();
  const styles = useStyles();
  const { token } = useLocalSearchParams<{ token: string }>();
  const [error, setError] = useState("");
  const [asked, setAsked] = useState("");

  useEffect(() => {
    if (token === ASKED) return;
    setAsked("");
    setError("");
    inviteOpened(token);
    acceptInvite(token)
      .then(({ spaceId, spaceName, status }) => {
        if (status === "requested") {
          setAsked(spaceName);
          // Used now. Left in the address, it would ask again on a reload, or for whoever signs in here next.
          router.setParams({ token: ASKED });
          return;
        }
        void refreshSpaces();
        router.replace({ pathname: "/spaces/[id]", params: { id: spaceId } });
      })
      .catch((e: Error) => setError(e.message));
  }, [token]);

  if (token === ASKED && !asked) return <Redirect href="/" />;
  return (
    <Screen>
      <View
        style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: space.lg, padding: space.xl }}
      >
        {asked ? (
          <>
            <Text style={[styles.sub, { textAlign: "center" }]}>
              You asked to join {asked}. It shows up in your spaces once the owner lets you in.
            </Text>
            <Button label="Go to your spaces" onPress={() => router.replace("/")} />
          </>
        ) : error ? (
          <>
            <Text style={[styles.sub, { textAlign: "center" }]}>{error}</Text>
            <Button label="Go to your spaces" onPress={() => router.replace("/")} />
          </>
        ) : (
          <>
            <ActivityIndicator color={colors.blueText} />
            <Text style={styles.sub}>Joining the space…</Text>
          </>
        )}
      </View>
    </Screen>
  );
}
