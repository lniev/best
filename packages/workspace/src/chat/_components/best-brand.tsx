import { EveronLogo } from "../../brand";
import styles from "./chat.module.css";

export function Welcome() {
  return (
    <div className={styles.intro}>
      <div className={styles.art}>
        <EveronLogo className={styles.hero} />
      </div>
      <h1>今天想聊点什么？</h1>
    </div>
  );
}
